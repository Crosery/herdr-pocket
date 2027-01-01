export interface SmoothStreamOptions {
  /** Target catch-up lag window (ms) when backlog grows (default: 140ms). */
  targetLagMs?: number;
  /** Minimum steady reveal speed in UTF-16 code units/sec (default: 140). */
  minCharsPerSec?: number;
  /** Maximum catch-up speed in UTF-16 code units/sec for bursts (default: Infinity / uncapped). */
  maxCharsPerSec?: number;
  /** Maximum single-frame dt clamp (ms) to prevent jumps after suspend (default: 50ms). */
  maxFrameDtMs?: number;
  /** Snap immediately to targetText without animating. */
  instant?: boolean;
  /**
   * When true, a newly mounted live message starts revealing smoothly from char 0 instead of
   * initializing at `targetText.length` (used exclusively for freshly-arrived live messages,
   * never for historical transcripts).
   */
  animateFromStart?: boolean;
  /**
   * When true, once revealing has started, finish smoothly gliding the remaining characters to
   * `targetText.length` even after `streaming` flips false (e.g. JSONL block / turn end), while
   * still snapping immediately on `instant`, reduced-motion, hidden tab, or shrink/rewrite.
   */
  allowDrainAfterStop?: boolean;
  /**
   * Stable per-message key (`scopeKey:rowId`) ensuring `animateFromStart` can only ever run ONCE
   * for a given message — remounts on tab/mode switches or scroll recycles snap straight to full text.
   */
  streamKey?: string;
}

export interface SmoothStreamState {
  /** Currently revealed prefix length in UTF-16 code units (always surrogate-pair safe). */
  displayedLen: number;
  /** Fractional character budget carried between high-Hz frames (prevents 120Hz truncation stall). */
  carry: number;
  /** Monotonic timestamp (ms) of the previous animation frame (`null` before first frame). */
  lastFrameMs: number | null;
}

export interface SmoothStreamStepResult {
  state: SmoothStreamState;
  displayedText: string;
  /** True while `displayedLen < targetText.length` and another animation frame is required. */
  active: boolean;
}

const DEFAULT_TARGET_LAG_MS = 140;
const DEFAULT_MIN_CHARS_PER_SEC = 140;
const DEFAULT_MAX_CHARS_PER_SEC = Number.POSITIVE_INFINITY;
const DEFAULT_MAX_FRAME_DT_MS = 50;
const NOMINAL_FIRST_FRAME_DT_MS = 8.333;

interface GraphemeSegment {
  segment: string;
  index: number;
}
interface GraphemeSegmenterLike {
  segment(input: string): Iterable<GraphemeSegment>;
}

let cachedGraphemeSegmenter: GraphemeSegmenterLike | null | undefined;

function getGraphemeSegmenter(): GraphemeSegmenterLike | null {
  if (cachedGraphemeSegmenter !== undefined) return cachedGraphemeSegmenter;
  try {
    const IntlObj = Intl as unknown as {
      Segmenter?: new (
        locales?: string | string[],
        options?: { granularity: "grapheme" | "word" | "sentence" },
      ) => GraphemeSegmenterLike;
    };
    if (typeof IntlObj?.Segmenter === "function") {
      cachedGraphemeSegmenter = new IntlObj.Segmenter(undefined, { granularity: "grapheme" });
      return cachedGraphemeSegmenter;
    }
  } catch {
    // Fallback to manual grapheme boundary scanner below.
  }
  cachedGraphemeSegmenter = null;
  return null;
}

function isCombiningOrExtendUnit(code: number): boolean {
  return (
    code === 0x200d ||
    code === 0xfe0e ||
    code === 0xfe0f ||
    code === 0x20e3 ||
    (code >= 0x0300 && code <= 0x036f) ||
    (code >= 0x1ab0 && code <= 0x1aff) ||
    (code >= 0x1dc0 && code <= 0x1dff) ||
    (code >= 0x20d0 && code <= 0x20ff) ||
    (code >= 0xfe20 && code <= 0xfe2f)
  );
}

function isRegionalIndicatorAt(text: string, i: number): boolean {
  if (i < 0 || i + 1 >= text.length) return false;
  if (text.charCodeAt(i) !== 0xd83c) return false;
  const lo = text.charCodeAt(i + 1);
  return lo >= 0xdde6 && lo <= 0xddff;
}

function isSkinToneAt(text: string, i: number): boolean {
  if (i < 0 || i + 1 >= text.length) return false;
  if (text.charCodeAt(i) !== 0xd83c) return false;
  const lo = text.charCodeAt(i + 1);
  return lo >= 0xdffb && lo <= 0xdfff;
}

function clampGraphemeManual(text: string, idx: number): number {
  const len = text.length;
  // 1. Complete any split surrogate pair or CRLF first.
  const prev = text.charCodeAt(idx - 1);
  const next = text.charCodeAt(idx);
  if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    idx += 1;
  } else if (prev === 0x0d && next === 0x0a) {
    idx += 1;
    return idx > len ? len : idx;
  }

  // 2. Keep Regional Indicator flag pairs intact (count contiguous RIs immediately before idx).
  let riCount = 0;
  let scanBack = idx - 2;
  while (scanBack >= 0 && isRegionalIndicatorAt(text, scanBack)) {
    riCount += 1;
    scanBack -= 2;
  }
  if (riCount % 2 === 1 && isRegionalIndicatorAt(text, idx)) {
    idx += 2;
  }

  // 3. Extend past combining marks, variation selectors, keycap enclosing mark, skin-tone modifiers, and ZWJ chains.
  let guard = 0;
  while (idx < len && guard < 32) {
    guard += 1;
    const c = text.charCodeAt(idx);
    if (c === 0x200d) {
      idx += 1;
      // Include the joined code point after ZWJ.
      if (idx < len) {
        const j0 = text.charCodeAt(idx);
        const j1 = idx + 1 < len ? text.charCodeAt(idx + 1) : 0;
        idx += j0 >= 0xd800 && j0 <= 0xdbff && j1 >= 0xdc00 && j1 <= 0xdfff ? 2 : 1;
      }
      continue;
    }
    if (isCombiningOrExtendUnit(c)) {
      idx += 1;
      continue;
    }
    if (isSkinToneAt(text, idx)) {
      idx += 2;
      continue;
    }
    break;
  }

  // Also handle idx sitting immediately after a ZWJ (include the joined character + trailing extenders).
  if (idx < len && text.charCodeAt(idx - 1) === 0x200d) {
    const j0 = text.charCodeAt(idx);
    const j1 = idx + 1 < len ? text.charCodeAt(idx + 1) : 0;
    idx += j0 >= 0xd800 && j0 <= 0xdbff && j1 >= 0xdc00 && j1 <= 0xdfff ? 2 : 1;
    return clampGraphemeManual(text, idx);
  }

  return idx > len ? len : idx;
}

function finiteOption(value: number | undefined, fallback: number, min: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(min, value) : fallback;
}

/** Creates an initial smooth-stream state positioned at `initialDisplayedLen` (default 0). */
export function createSmoothStreamState(initialDisplayedLen = 0): SmoothStreamState {
  const safeLen = Number.isFinite(initialDisplayedLen) ? Math.max(0, Math.floor(initialDisplayedLen)) : 0;
  return {
    displayedLen: safeLen,
    carry: 0,
    lastFrameMs: null,
  };
}

/**
 * Adjusts a UTF-16 slice boundary so it NEVER splits a surrogate pair (emoji / astral CJK),
 * extended grapheme cluster (ZWJ family emoji, Regional Indicator flag pairs, Fitzpatrick skin-tone
 * modifiers, keycap sequences, combining diacritical marks, variation selectors), or CRLF pair.
 */
export function clampSurrogateSafeIndex(text: string, rawIndex: number): number {
  const len = text.length;
  if (len === 0 || !Number.isFinite(rawIndex) || rawIndex <= 0) return 0;
  if (rawIndex >= len) return len;

  const idx = Math.floor(rawIndex);
  const prev = text.charCodeAt(idx - 1);
  const next = text.charCodeAt(idx);

  // O(1) fast path for safe ASCII / Latin / common CJK boundaries that cannot sit mid-grapheme.
  if (
    prev !== 0x0d &&
    prev !== 0x200d &&
    (prev < 0xd800 || prev > 0xdfff) &&
    next < 0x0300 &&
    next !== 0x0a
  ) {
    return idx;
  }
  if (
    prev >= 0x4e00 &&
    prev <= 0x9fff &&
    ((next >= 0x4e00 && next <= 0x9fff) ||
      (next >= 0x3000 && next <= 0x303f) ||
      (next >= 0xff00 && next <= 0xffef))
  ) {
    return idx;
  }

  const seg = getGraphemeSegmenter();
  if (seg) {
    // Expand a bounded local window backward past any contiguous cluster/RI/ZWJ run so Regional
    // Indicator parity and ZWJ chains are always evaluated from a true cluster boundary.
    let winStart = Math.max(0, idx - 64);
    while (winStart > 0 && idx - winStart < 256) {
      const ch = text.charCodeAt(winStart - 1);
      if (ch < 0x0300 && ch !== 0x0d && ch !== 0x0a) break;
      winStart -= 1;
    }
    if (winStart > 0) {
      const before = text.charCodeAt(winStart - 1);
      const at = text.charCodeAt(winStart);
      if (before >= 0xd800 && before <= 0xdbff && at >= 0xdc00 && at <= 0xdfff) {
        winStart -= 1;
      }
    }

    let winEnd = Math.min(len, idx + 64);
    if (winEnd < len) {
      const before = text.charCodeAt(winEnd - 1);
      const at = text.charCodeAt(winEnd);
      if (before >= 0xd800 && before <= 0xdbff && at >= 0xdc00 && at <= 0xdfff) {
        winEnd += 1;
      }
    }

    const slice = text.slice(winStart, winEnd);
    const localIdx = idx - winStart;
    for (const part of seg.segment(slice)) {
      const segStart = part.index;
      const segEnd = segStart + part.segment.length;
      if (localIdx === segStart) {
        return winStart + segStart;
      }
      if (localIdx > segStart && localIdx < segEnd) {
        return Math.min(len, winStart + segEnd);
      }
      if (segStart > localIdx) break;
    }
  }

  return clampGraphemeManual(text, idx);
}

/**
 * Checks whether `nextText` is an append-compatible continuation of `prevText` for the already
 * revealed prefix. Non-prefix rewrites snap immediately instead of morphing mid-word.
 */
export function isStreamingPrefixCompatible(
  prevText: string,
  nextText: string,
  displayedLen: number,
): boolean {
  if (displayedLen <= 0 || prevText.length === 0) return true;
  if (nextText.length < displayedLen) return false;
  const checkLen = Math.min(displayedLen, prevText.length, 32);
  for (let i = 0; i < checkLen; i += 1) {
    if (prevText.charCodeAt(i) !== nextText.charCodeAt(i)) return false;
  }
  // Also spot-check near the reveal frontier to catch mid-text edits on long messages in O(1).
  if (displayedLen > 32 && prevText.length >= displayedLen) {
    const tailStart = Math.max(32, displayedLen - 16);
    for (let i = tailStart; i < displayedLen; i += 1) {
      if (prevText.charCodeAt(i) !== nextText.charCodeAt(i)) return false;
    }
  }
  return true;
}

/**
 * Advances a smooth-streaming reveal state by one frame using monotonic wall/rAF timestamps.
 * Frame-rate independent (60Hz / 75Hz / 120Hz ProMotion / 144Hz), adaptive catch-up proportional
 * to backlog, strictly monotonic on growing text, surrogate-pair safe, and instant-snapping on
 * finalize, shrink, reduced-motion, or hidden tabs.
 */
export function stepSmoothStream(
  state: SmoothStreamState,
  targetText: string,
  nowMs: number,
  opts?: SmoothStreamOptions,
): SmoothStreamStepResult {
  const targetLen = targetText.length;
  const prevLastFrame =
    typeof state.lastFrameMs === "number" && Number.isFinite(state.lastFrameMs)
      ? state.lastFrameMs
      : null;
  const safeNow =
    typeof nowMs === "number" && Number.isFinite(nowMs)
      ? nowMs
      : (prevLastFrame ?? 0);
  const nextLastFrameMs = prevLastFrame === null ? safeNow : Math.max(prevLastFrame, safeNow);
  const curLen = Number.isFinite(state.displayedLen) ? Math.max(0, Math.floor(state.displayedLen)) : 0;

  // Instant snap on finalize, empty target, shrink/reset, or already caught up.
  if (opts?.instant || targetLen === 0 || curLen >= targetLen) {
    return {
      state: {
        displayedLen: targetLen,
        carry: 0,
        lastFrameMs: nextLastFrameMs,
      },
      displayedText: targetText,
      active: false,
    };
  }

  const maxFrameDtMs = finiteOption(opts?.maxFrameDtMs, DEFAULT_MAX_FRAME_DT_MS, 8);
  let dtMs: number;
  if (prevLastFrame === null) {
    dtMs = NOMINAL_FIRST_FRAME_DT_MS;
  } else if (safeNow <= prevLastFrame) {
    dtMs = 0;
  } else {
    dtMs = Math.min(maxFrameDtMs, safeNow - prevLastFrame);
  }

  const targetLagMs = finiteOption(opts?.targetLagMs, DEFAULT_TARGET_LAG_MS, 24);
  const minCharsPerSec = finiteOption(opts?.minCharsPerSec, DEFAULT_MIN_CHARS_PER_SEC, 10);
  const maxCharsPerSec =
    typeof opts?.maxCharsPerSec === "number" && Number.isFinite(opts.maxCharsPerSec)
      ? Math.max(minCharsPerSec, opts.maxCharsPerSec)
      : DEFAULT_MAX_CHARS_PER_SEC;

  const backlog = targetLen - curLen;
  // Uncapped analytical exponential ease-out (`backlog * (1 - exp(-dt / tau))`):
  // mathematically identical across 60 / 75 / 120 / 144 / 165 / 240 / 360Hz+ displays —
  // glides rapidly on large bursts and decelerates softly into rest without jarring linear stops.
  const easedFrameChars = dtMs > 0 ? backlog * (1 - Math.exp(-dtMs / targetLagMs)) : 0;
  const minFrameChars = (minCharsPerSec * dtMs) / 1000;
  const rawFrameChars = Math.max(minFrameChars, easedFrameChars);
  const frameChars = Number.isFinite(maxCharsPerSec)
    ? Math.min((maxCharsPerSec * dtMs) / 1000, rawFrameChars)
    : rawFrameChars;

  const prevCarry = Number.isFinite(state.carry) && state.carry > 0 ? state.carry : 0;
  const budget = prevCarry + frameChars;
  const wholeStep = Number.isFinite(budget) ? Math.floor(budget) : 0;
  const nextCarry = Number.isFinite(budget) ? (wholeStep > 0 ? budget - wholeStep : budget) : 0;

  if (wholeStep <= 0) {
    const safeCur = clampSurrogateSafeIndex(targetText, curLen);
    const done = safeCur >= targetLen;
    return {
      state: {
        displayedLen: safeCur,
        carry: done ? 0 : nextCarry,
        lastFrameMs: nextLastFrameMs,
      },
      displayedText: done ? targetText : targetText.slice(0, safeCur),
      active: !done,
    };
  }

  const rawNext = Math.min(targetLen, curLen + wholeStep);
  const safeNext = clampSurrogateSafeIndex(targetText, rawNext);
  const finalLen = Math.max(curLen, Math.min(targetLen, safeNext));
  const done = finalLen >= targetLen;

  return {
    state: {
      displayedLen: finalLen,
      carry: done ? 0 : nextCarry,
      lastFrameMs: nextLastFrameMs,
    },
    displayedText: done ? targetText : targetText.slice(0, finalLen),
    active: !done,
  };
}
