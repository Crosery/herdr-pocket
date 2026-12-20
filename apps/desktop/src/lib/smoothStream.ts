import { useEffect, useRef, useState } from "react";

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

export interface MarkdownPrefixSplit {
  /** Completed leading Markdown blocks whose AST cannot be altered by future appended text. */
  stable: string;
  /** Active trailing Markdown block currently receiving streamed tokens. */
  tail: string;
  /** Character index of the `\n` immediately before the blank line separating `stable` and `tail` (0 when unsplit). */
  splitIndex: number;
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

/**
 * Splits a streaming Markdown document at the latest blank line outside any fenced code block
 * (``` or ~~~) so completed historical blocks stay memoized (`===` stable prefix) while only the
 * active trailing block re-parses at 60-120fps.
 *
 * Strictly obeys CommonMark's 0-3 ASCII space fence indentation rule: 4+ spaces or tabs never open
 * or close a fenced code block.
 *
 * Pass `fromOffset` (a previously verified `splitIndex + 1` where no fence was open) to scan only
 * newly streamed bytes in O(delta) per frame.
 */
export function splitStableMarkdownPrefix(text: string, fromOffset = 0): MarkdownPrefixSplit {
  const len = text.length;
  if (len === 0) return { stable: "", tail: "", splitIndex: 0 };

  let pos = fromOffset > 0 && fromOffset < len ? fromOffset : 0;
  let fenceChar = 0; // 0 = none, 96 = '`', 126 = '~'
  let fenceLen = 0;
  let lastSafeSplit = 0;

  while (pos < len) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl < 0 ? len : nl;

    // Trim leading horizontal whitespace (spaces / tabs) to classify blank lines.
    let s = pos;
    while (s < lineEnd) {
      const c = text.charCodeAt(s);
      if (c !== 32 && c !== 9) break;
      s += 1;
    }

    // Trim trailing horizontal whitespace & CR.
    let e = lineEnd;
    while (e > s) {
      const c = text.charCodeAt(e - 1);
      if (c !== 32 && c !== 9 && c !== 13) break;
      e -= 1;
    }

    // Per CommonMark: ONLY 0-3 leading ASCII spaces (never tabs, never >= 4 spaces) may open/close a fence.
    let indentSpaces = 0;
    while (pos + indentSpaces < s && indentSpaces < 4 && text.charCodeAt(pos + indentSpaces) === 32) {
      indentSpaces += 1;
    }
    const validFenceIndent = indentSpaces <= 3 && pos + indentSpaces === s;

    if (fenceLen > 0) {
      // Closing fence: 0-3 leading ASCII spaces followed solely by >= fenceLen of fenceChar.
      if (validFenceIndent && e - s >= fenceLen) {
        let allMatch = true;
        for (let k = s; k < e; k += 1) {
          if (text.charCodeAt(k) !== fenceChar) {
            allMatch = false;
            break;
          }
        }
        if (allMatch) {
          fenceChar = 0;
          fenceLen = 0;
        }
      }
    } else if (s === e) {
      // Blank line outside a code fence terminates paragraphs, tables, blockquotes, and wrapped links.
      // Only split when content follows after this blank line and there is a preceding line.
      if (pos > 0 && nl >= 0 && nl + 1 < len) {
        lastSafeSplit = pos - 1;
      }
    } else if (validFenceIndent) {
      const firstCh = text.charCodeAt(s);
      if (firstCh === 96 || firstCh === 126) {
        let run = 0;
        while (s + run < e && text.charCodeAt(s + run) === firstCh) run += 1;
        if (run >= 3) {
          // Per CommonMark: backtick fence info strings cannot contain backticks.
          let validFence = true;
          if (firstCh === 96) {
            for (let k = s + run; k < e; k += 1) {
              if (text.charCodeAt(k) === 96) {
                validFence = false;
                break;
              }
            }
          }
          if (validFence) {
            fenceChar = firstCh;
            fenceLen = run;
          }
        }
      }
    }

    if (nl < 0) break;
    pos = nl + 1;
  }

  if (lastSafeSplit <= 0) {
    return { stable: "", tail: text, splitIndex: 0 };
  }

  const stableEnd = lastSafeSplit > 0 && text.charCodeAt(lastSafeSplit - 1) === 13 ? lastSafeSplit - 1 : lastSafeSplit;
  return {
    stable: text.slice(0, stableEnd),
    tail: text.slice(lastSafeSplit + 1),
    splitIndex: lastSafeSplit,
  };
}

const CONCAT_BOLD_HEADER_RE = /([^\s*])\*\*\*\*(?=[^\s*])/g;

function stripLeadingSignatures(text: string): string {
  const len = text.length;
  if (len < 23 || !text.includes("<")) return text;
  let pos = 0;
  let lower: string | null = null;
  let stripped = false;
  while (pos < len) {
    let ws = pos;
    while (ws < len) {
      const c = text.charCodeAt(ws);
      if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break;
      ws += 1;
    }
    if (ws >= len || text.charCodeAt(ws) !== 60) break;
    if (lower === null) lower = text.toLowerCase();
    if (!lower.startsWith("<signature>", ws)) break;
    const closeIdx = lower.indexOf("</signature>", ws + 11);
    if (closeIdx < 0) break;
    pos = closeIdx + 12;
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break;
      pos += 1;
    }
    stripped = true;
  }
  return stripped ? text.slice(pos) : text;
}

function splitConcatenatedBoldLine(line: string, replacement: string): string {
  if (!line.includes("****")) return line;
  if (!line.includes("`")) {
    return line.replace(CONCAT_BOLD_HEADER_RE, replacement);
  }
  const len = line.length;
  let out = "";
  let segStart = 0;
  let i = 0;
  let unclosedRuns: Set<number> | null = null;
  while (i < len) {
    if (line.charCodeAt(i) !== 96) {
      i += 1;
      continue;
    }
    let run = 1;
    while (i + run < len && line.charCodeAt(i + run) === 96) run += 1;
    let closeStart = -1;
    if (!unclosedRuns?.has(run)) {
      let search = i + run;
      while (search < len) {
        const nextTick = line.indexOf("`", search);
        if (nextTick < 0) break;
        let closeRun = 1;
        while (nextTick + closeRun < len && line.charCodeAt(nextTick + closeRun) === 96) closeRun += 1;
        if (closeRun === run) {
          closeStart = nextTick;
          break;
        }
        search = nextTick + closeRun;
      }
    }
    if (closeStart >= 0) {
      if (i > segStart) {
        out += line.slice(segStart, i).replace(CONCAT_BOLD_HEADER_RE, replacement);
      }
      const codeEnd = closeStart + run;
      out += line.slice(i, codeEnd);
      segStart = codeEnd;
      i = codeEnd;
    } else {
      if (!unclosedRuns) unclosedRuns = new Set<number>();
      unclosedRuns.add(run);
      i += run;
    }
  }
  if (segStart < len) {
    out += line.slice(segStart).replace(CONCAT_BOLD_HEADER_RE, replacement);
  }
  return out;
}

/**
 * Normalizes raw reasoning/thinking text before Markdown rendering:
 * - Strips leaked leading `<signature>...</signature>` headers in O(n).
 * - Splits adjacent concatenated Codex summary headers (`**TitleA****TitleB**` -> `**TitleA**\n\n**TitleB**`)
 *   while preserving fenced code blocks (` ``` ` / ` ~~~ `), inline code spans, horizontal rules, and normal prose.
 */
export function normalizeReasoningText(text: string): string {
  if (!text) return "";
  const out = stripLeadingSignatures(text);
  if (!out.includes("****")) return out;
  if (!out.includes("`") && !out.includes("~")) {
    return out.replace(CONCAT_BOLD_HEADER_RE, "$1**\n\n**");
  }

  const len = out.length;
  let pos = 0;
  let fenceChar = 0;
  let fenceLen = 0;
  let changed = false;
  const parts: string[] = [];

  while (pos < len) {
    const nl = out.indexOf("\n", pos);
    const lineEnd = nl < 0 ? len : nl;
    const rawLine = out.slice(pos, lineEnd);

    let s = pos;
    while (s < lineEnd && out.charCodeAt(s) === 32 && s - pos < 4) s += 1;
    let e = lineEnd;
    while (e > s) {
      const c = out.charCodeAt(e - 1);
      if (c !== 32 && c !== 9 && c !== 13) break;
      e -= 1;
    }
    const validFenceIndent = s - pos <= 3 && (s === lineEnd || (out.charCodeAt(s) !== 32 && out.charCodeAt(s) !== 9));

    if (fenceLen > 0) {
      if (validFenceIndent && e - s >= fenceLen) {
        let allMatch = true;
        for (let k = s; k < e; k += 1) {
          if (out.charCodeAt(k) !== fenceChar) {
            allMatch = false;
            break;
          }
        }
        if (allMatch) {
          fenceChar = 0;
          fenceLen = 0;
        }
      }
      parts.push(rawLine);
    } else {
      let openedFence = false;
      if (validFenceIndent && s < e) {
        const firstCh = out.charCodeAt(s);
        if (firstCh === 96 || firstCh === 126) {
          let run = 0;
          while (s + run < e && out.charCodeAt(s + run) === firstCh) run += 1;
          if (run >= 3) {
            let validFence = true;
            if (firstCh === 96) {
              for (let k = s + run; k < e; k += 1) {
                if (out.charCodeAt(k) === 96) {
                  validFence = false;
                  break;
                }
              }
            }
            if (validFence) {
              fenceChar = firstCh;
              fenceLen = run;
              openedFence = true;
            }
          }
        }
      }
      if (openedFence || !rawLine.includes("****")) {
        parts.push(rawLine);
      } else {
        const nextLine = splitConcatenatedBoldLine(rawLine, "$1**\n\n**");
        if (nextLine !== rawLine) changed = true;
        parts.push(nextLine);
      }
    }

    if (nl < 0) break;
    pos = nl + 1;
  }

  if (!changed) return out;
  if (len > 0 && out.charCodeAt(len - 1) === 10) {
    parts.push("");
  }
  return parts.join("\n");
}

function cleanThinkingPreviewSegment(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const noBold = trimmed.includes("**") ? trimmed.replace(/\*\*/g, "").trim() : trimmed;
  if (!noBold) return "";
  return noBold.charCodeAt(0) === 35 ? noBold.replace(/^#+\s+/, "").trim() : noBold;
}

function extractPreviewFromLine(rawLine: string, streaming: boolean): string {
  if (!rawLine) return "";
  if (rawLine.includes("****")) {
    const split = splitConcatenatedBoldLine(rawLine, "$1**\n**");
    if (split !== rawLine) {
      const segs = split.split("\n");
      if (!streaming) {
        for (let i = 0; i < segs.length; i += 1) {
          const clean = cleanThinkingPreviewSegment(segs[i]!);
          if (clean) return clean;
        }
        return "";
      }
      for (let i = segs.length - 1; i >= 0; i -= 1) {
        const clean = cleanThinkingPreviewSegment(segs[i]!);
        if (clean) return clean;
      }
      return "";
    }
  }
  return cleanThinkingPreviewSegment(rawLine);
}

/**
 * Extracts a single-line preview from thinking text in O(line length) without splitting the whole
 * document: strips leading `<signature>`, splits concatenated Codex `****` boundaries, cleans
 * Markdown `#` / `**` tokens, and returns the LATEST non-empty line while actively streaming
 * or the FIRST non-empty line once finalized.
 */
export function extractThinkingPreview(text: string, streaming: boolean): string {
  const cleaned = stripLeadingSignatures(text);
  const len = cleaned.length;
  if (len === 0) return "";

  if (!streaming) {
    let pos = 0;
    while (pos < len) {
      const nl = cleaned.indexOf("\n", pos);
      const end = nl < 0 ? len : nl;
      const line = extractPreviewFromLine(cleaned.slice(pos, end), false);
      if (line) return line;
      if (nl < 0) break;
      pos = nl + 1;
    }
    return "";
  }

  let end = len;
  while (end > 0) {
    const nl = cleaned.lastIndexOf("\n", end - 1);
    const start = nl < 0 ? 0 : nl + 1;
    const line = extractPreviewFromLine(cleaned.slice(start, end), true);
    if (line) return line;
    if (nl < 0) break;
    end = nl;
  }
  return "";
}

export interface CollapsibleToggleState {
  open: boolean;
  userToggled: boolean;
}

/**
 * Syncs a collapsible thinking/activity block with `defaultOpen` changes WITHOUT ever overriding
 * an explicit user expand/collapse across streaming deltas or `partial -> final` transitions.
 */
export function syncCollapsibleDefaultOpen(
  prev: CollapsibleToggleState,
  defaultOpen: boolean,
): CollapsibleToggleState {
  if (prev.userToggled) return prev;
  if (prev.open === defaultOpen) return prev;
  return { open: defaultOpen, userToggled: false };
}

/** Records an explicit user toggle so subsequent streaming updates preserve their choice. */
export function toggleCollapsibleOpen(prev: CollapsibleToggleState): CollapsibleToggleState {
  return { open: !prev.open, userToggled: true };
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function isTabHidden(): boolean {
  return typeof document !== "undefined" && Boolean(document.hidden);
}

export interface LiveArrivalItem {
  id: string;
  streamable: boolean;
  ts?: number;
}

export interface LiveArrivalTracker {
  scopeKey: string;
  hydrated: boolean;
  seenIds: Set<string>;
  freshIds: Set<string>;
  /** Arrival timestamp (ms) per fresh ID so idle/backgrounded rows expire instead of replaying on remount. */
  freshAt?: Map<string, number>;
}

const MAX_SEEN_ARRIVAL_IDS = 4000;
const MAX_FRESH_ARRIVAL_IDS = 16;
const LIVE_FRESH_WINDOW_MS = 20_000;
const FRESH_IDLE_TTL_MS = 6_000;

/** Creates a per-chat tracker distinguishing historical hydration from freshly arrived live AI rows. */
export function createLiveArrivalTracker(scopeKey = ""): LiveArrivalTracker {
  return {
    scopeKey,
    hydrated: false,
    seenIds: new Set<string>(),
    freshIds: new Set<string>(),
    freshAt: new Map<string, number>(),
  };
}

function addBoundedId(set: Set<string>, id: string, limit: number): void {
  if (set.has(id)) return;
  set.add(id);
  if (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

function clearFresh(tracker: LiveArrivalTracker): void {
  tracker.freshIds.clear();
  tracker.freshAt?.clear();
}

function markFresh(tracker: LiveArrivalTracker, id: string, nowMs: number): void {
  if (!tracker.freshAt) tracker.freshAt = new Map<string, number>();
  if (tracker.freshIds.has(id)) return;
  tracker.freshIds.add(id);
  tracker.freshAt.set(id, nowMs);
  if (tracker.freshIds.size > MAX_FRESH_ARRIVAL_IDS) {
    const oldest = tracker.freshIds.values().next().value;
    if (oldest !== undefined) {
      tracker.freshIds.delete(oldest);
      tracker.freshAt.delete(oldest);
    }
  }
}

function pruneExpiredIdleFresh(tracker: LiveArrivalTracker, isWorking: boolean, nowMs: number): void {
  if (isWorking || !tracker.freshAt || tracker.freshIds.size === 0) return;
  for (const id of [...tracker.freshIds]) {
    const at = tracker.freshAt.get(id);
    if (at !== undefined && nowMs - at > FRESH_IDLE_TTL_MS) {
      tracker.freshIds.delete(id);
      tracker.freshAt.delete(id);
    }
  }
}

function isStaleTimestamp(ts: number | undefined, nowMs: number): boolean {
  return typeof ts === "number" && ts > 0 && Math.abs(nowMs - ts) > LIVE_FRESH_WINDOW_MS;
}

/**
 * Classifies which streamable row IDs arrived LIVE after the conversation hydrated.
 *
 * Guarantees:
 * - Opening an existing chat, switching agents/tabs/modes, hidden background catch-up,
 *   `session_replace` of a full history, or prepending older history (`loadOlderEvents`)
 *   NEVER marks old or off-screen messages as fresh (zero fake replay).
 * - Only genuinely live `assistant` / `thinking` rows arriving while the chat is visible
 *   animate smoothly from char 0, and finished idle rows expire quickly so remounting
 *   never replays them.
 */
export function updateLiveArrivalTracker(
  tracker: LiveArrivalTracker,
  input: {
    scopeKey: string;
    items: readonly LiveArrivalItem[];
    isWorking?: boolean;
    /** Set true when the chat is known to be loaded-empty (e.g. fresh session or user just sent a prompt). */
    emptyReady?: boolean;
    /** False when the chat tab/pane is hidden or unfocused; hidden arrivals are absorbed silently. */
    isVisible?: boolean;
    nowMs?: number;
  },
): ReadonlySet<string> {
  const { scopeKey, items, isWorking = false, emptyReady = false, isVisible = true } = input;
  const nowMs = typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();

  if (tracker.scopeKey !== scopeKey) {
    tracker.scopeKey = scopeKey;
    tracker.hydrated = false;
    tracker.seenIds.clear();
    clearFresh(tracker);
  }

  // While the pane/tab is hidden (e.g. background tab, Terminal mode, hibernated DOM), absorb
  // all arriving rows into seenIds and drop any pending fresh animations so switching back
  // renders completed text immediately with zero fake streaming.
  if (!isVisible) {
    if (items.length > 0) {
      tracker.hydrated = true;
      for (const item of items) {
        addBoundedId(tracker.seenIds, item.id, MAX_SEEN_ARRIVAL_IDS);
      }
    }
    clearFresh(tracker);
    return tracker.freshIds;
  }

  pruneExpiredIdleFresh(tracker, isWorking, nowMs);

  if (items.length === 0) {
    if (emptyReady) tracker.hydrated = true;
    return tracker.freshIds;
  }

  if (!tracker.hydrated) {
    tracker.hydrated = true;
    for (const item of items) {
      addBoundedId(tracker.seenIds, item.id, MAX_SEEN_ARRIVAL_IDS);
    }
    // DeepSeek Harness parity: entering/hydrating a chat with existing messages NEVER replays
    // from character 0; only genuinely new arrivals after hydration animate.
    return tracker.freshIds;
  }

  let lastSeenIdx = -1;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (tracker.seenIds.has(items[i]!.id)) {
      lastSeenIdx = i;
      break;
    }
  }

  // Full session_replace / rewind OR initial historical batch arriving after a premature
  // emptyReady: re-hydrate cleanly without replaying history.
  const looksLikeHistoricalBatch =
    lastSeenIdx < 0 &&
    ((items.length > 2 && tracker.seenIds.size > 0) ||
      (tracker.seenIds.size === 0 &&
        (items.length > 3 || items.some((it) => it.streamable && isStaleTimestamp(it.ts, nowMs)))));
  if (looksLikeHistoricalBatch) {
    tracker.seenIds.clear();
    clearFresh(tracker);
    for (const item of items) {
      addBoundedId(tracker.seenIds, item.id, MAX_SEEN_ARRIVAL_IDS);
    }
    return tracker.freshIds;
  }

  // Large multi-row tail backfill while idle (e.g. reconnect or catch-up after being away)
  // should render immediately instead of replaying several completed turns.
  let newTailStreamable = 0;
  if (!isWorking) {
    for (let i = Math.max(0, lastSeenIdx + 1); i < items.length; i += 1) {
      const item = items[i]!;
      if (!tracker.seenIds.has(item.id) && item.streamable) newTailStreamable += 1;
    }
  }
  const suppressIdleBackfill = !isWorking && newTailStreamable > 3;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (tracker.seenIds.has(item.id)) continue;
    addBoundedId(tracker.seenIds, item.id, MAX_SEEN_ARRIVAL_IDS);
    // Rows inserted BEFORE the last known row are prepended older history — never animate them.
    if (i > lastSeenIdx && item.streamable) {
      if (suppressIdleBackfill) continue;
      if (!isWorking && isStaleTimestamp(item.ts, nowMs)) continue;
      markFresh(tracker, item.id, nowMs);
    }
  }

  return tracker.freshIds;
}

/**
 * React hook that drives an isolated uncapped-Hz `requestAnimationFrame` reveal strictly inside the
 * active streaming leaf component.
 *
 * Guarantees:
 * - Zero fake replay on history load / session switch (`animateFromStart` defaults to `false`).
 * - Smooth reveal from char 0 when `animateFromStart` is enabled for freshly arrived live messages,
 *   with optional `allowDrainAfterStop` so JSONL block arrivals glide cleanly to 100% even if the
 *   turn completes mid-reveal.
 * - Instant synchronous snap on `opts.instant`, `prefers-reduced-motion: reduce`, `document.hidden`,
 *   or when `targetText` shrinks / rewrites non-monotonically.
 * - Uninterrupted locked rAF cadence across incoming SSE chunks until fully caught up, then 0% CPU.
 */
const CONSUMED_INITIAL_STREAM_KEYS = new Set<string>();
const MAX_CONSUMED_INITIAL_STREAM_KEYS = 1000;

/**
 * Claims one-shot permission for a message (`streamKey`) to reveal from char 0.
 * Any subsequent mount for the same message (tab switch, mode toggle, split resize, hibernation wake)
 * returns `false` so already-seen text renders immediately without fake left-to-right replay.
 */
export function claimInitialStreamAnimation(streamKey?: string): boolean {
  if (!streamKey) return true;
  if (CONSUMED_INITIAL_STREAM_KEYS.has(streamKey)) return false;
  CONSUMED_INITIAL_STREAM_KEYS.add(streamKey);
  if (CONSUMED_INITIAL_STREAM_KEYS.size > MAX_CONSUMED_INITIAL_STREAM_KEYS) {
    const oldest = CONSUMED_INITIAL_STREAM_KEYS.values().next().value;
    if (oldest !== undefined) CONSUMED_INITIAL_STREAM_KEYS.delete(oldest);
  }
  return true;
}

export function resetConsumedStreamKeysForTest(): void {
  CONSUMED_INITIAL_STREAM_KEYS.clear();
}

export function useSmoothStreamText(
  targetText: string,
  streaming: boolean,
  opts?: SmoothStreamOptions,
): { displayedText: string; isAnimating: boolean } {
  const canRaf = typeof requestAnimationFrame === "function" && typeof cancelAnimationFrame === "function";
  const hardInstant = Boolean(opts?.instant) || !canRaf || prefersReducedMotion() || isTabHidden();
  const allowDrain = Boolean(opts?.allowDrainAfterStop);
  const shouldAnimate = !hardInstant && (streaming || allowDrain);

  const stateRef = useRef<SmoothStreamState | null>(null);
  if (stateRef.current === null) {
    const startFromZero =
      Boolean(opts?.animateFromStart) &&
      shouldAnimate &&
      claimInitialStreamAnimation(opts?.streamKey);
    stateRef.current = createSmoothStreamState(startFromZero ? 0 : targetText.length);
  }
  const initialLen = stateRef.current.displayedLen;
  const prevTargetRef = useRef<string>(targetText);
  const targetTextRef = useRef<string>(targetText);
  const streamingRef = useRef<boolean>(streaming);
  const allowDrainRef = useRef<boolean>(allowDrain);
  const optsRef = useRef<SmoothStreamOptions | undefined>(opts);
  const rafIdRef = useRef<number | null>(null);
  const lastRenderedLenRef = useRef<number>(initialLen);
  const [, setDisplayedLen] = useState<number>(() => initialLen);

  targetTextRef.current = targetText;
  streamingRef.current = streaming;
  allowDrainRef.current = allowDrain;
  optsRef.current = opts;

  const compatible = isStreamingPrefixCompatible(
    prevTargetRef.current,
    targetText,
    stateRef.current.displayedLen,
  );

  if (!shouldAnimate || !compatible || targetText.length < stateRef.current.displayedLen) {
    stateRef.current = {
      displayedLen: targetText.length,
      carry: 0,
      lastFrameMs: null,
    };
  }
  prevTargetRef.current = targetText;

  const effectiveLen = Math.min(stateRef.current.displayedLen, targetText.length);
  lastRenderedLenRef.current = effectiveLen;
  const displayedText = effectiveLen >= targetText.length ? targetText : targetText.slice(0, effectiveLen);
  const isAnimating = shouldAnimate && effectiveLen < targetText.length;

  // Effect A: Own unmount cancellation ONLY so `streaming: true -> false` with `allowDrainAfterStop: true`
  // NEVER cancels an active draining rAF loop mid-reveal.
  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, []);

  // Effect B: Snap & cancel when animation is disabled (`!shouldAnimate`), or watch tab hide while active.
  // Cleanup ONLY unregisters `visibilitychange` — NEVER cancels an active draining rAF on state flips.
  useEffect(() => {
    if (!shouldAnimate) {
      if (rafIdRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      const fullLen = targetTextRef.current.length;
      if (stateRef.current && stateRef.current.displayedLen !== fullLen) {
        stateRef.current = {
          displayedLen: fullLen,
          carry: 0,
          lastFrameMs: null,
        };
        setDisplayedLen(fullLen);
      }
      return;
    }

    const onVisibilityChange = () => {
      if (!isTabHidden()) return;
      if (rafIdRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      const fullLen = targetTextRef.current.length;
      if (stateRef.current && stateRef.current.displayedLen !== fullLen) {
        stateRef.current = { displayedLen: fullLen, carry: 0, lastFrameMs: null };
        setDisplayedLen(fullLen);
      }
    };

    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    return () => {
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [shouldAnimate]);

  // Effect C: Lazily start the rAF loop when new text arrives or drain continues, without cancelling an active loop.
  useEffect(() => {
    if (!shouldAnimate || !canRaf) return;
    if (!stateRef.current || stateRef.current.displayedLen >= targetText.length) return;
    if (rafIdRef.current !== null) return;

    const tick = (nowMs: number) => {
      rafIdRef.current = null;
      const curTarget = targetTextRef.current;
      const curStreaming = streamingRef.current;
      const curAllowDrain = allowDrainRef.current;
      const curOpts = optsRef.current;

      if ((!curStreaming && !curAllowDrain) || Boolean(curOpts?.instant) || prefersReducedMotion() || isTabHidden() || !stateRef.current) {
        stateRef.current = {
          displayedLen: curTarget.length,
          carry: 0,
          lastFrameMs: null,
        };
        if (lastRenderedLenRef.current !== curTarget.length) {
          lastRenderedLenRef.current = curTarget.length;
          setDisplayedLen(curTarget.length);
        }
        return;
      }

      const res = stepSmoothStream(stateRef.current, curTarget, nowMs, curOpts);
      stateRef.current = res.state;
      if (res.state.displayedLen !== lastRenderedLenRef.current) {
        lastRenderedLenRef.current = res.state.displayedLen;
        setDisplayedLen(res.state.displayedLen);
      }
      if (res.active) {
        rafIdRef.current = requestAnimationFrame(tick);
      } else {
        stateRef.current = {
          ...res.state,
          lastFrameMs: null,
        };
      }
    };

    rafIdRef.current = requestAnimationFrame(tick);
  }, [allowDrain, canRaf, shouldAnimate, streaming, targetText]);

  return { displayedText, isAnimating };
}
