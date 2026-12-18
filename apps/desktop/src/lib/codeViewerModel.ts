/**
 * Pure, framework-agnostic virtualization, search, selection, minimap, and
 * scroll-memory primitives for Herdr Pocket's zero-flicker text/code reader
 * (`VirtualizedCodeViewer`).
 *
 * Zero React or DOM globals required at import time so Node unit & chaos tests
 * can import and fuzz every code path directly.
 */

export const DEFAULT_CODE_LINE_HEIGHT_PX = 20;
export const DEFAULT_VIRTUAL_OVERSCAN_LINES = 30;
export const MAX_LINE_HIGHLIGHT_CHARS = 4_000;
export const MAX_RENDERED_CODE_LINE_CHARS = 4_096;
export const DEFAULT_MAX_SEARCH_MATCHES = 5_000;
export const MAX_SCROLL_MEMORY_ENTRIES = 64;

export interface TruncatedDisplayCodeLine {
  displayText: string;
  truncated: boolean;
  omittedChars: number;
  omittedLabel: string;
}

/**
 * Caps rendered DOM characters for a single source line (`4,096` chars default)
 * so 1 MB+ single-line base64 `data:image/` HTML lines or minified bundles never stall
 * WebKit CoreText / HarfBuzz glyph shaping, while leaving raw `lines[idx]` untouched for lossless copy.
 */
export function truncateDisplayCodeLine(
  lineText: string,
  maxChars = MAX_RENDERED_CODE_LINE_CHARS,
): TruncatedDisplayCodeLine {
  const cap = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : MAX_RENDERED_CODE_LINE_CHARS;
  if (lineText.length <= cap) {
    return {
      displayText: lineText,
      truncated: false,
      omittedChars: 0,
      omittedLabel: "",
    };
  }
  const omittedChars = lineText.length - cap;
  const omittedSize =
    omittedChars >= 1024 * 1024
      ? `${(omittedChars / (1024 * 1024)).toFixed(1)} MB`
      : omittedChars >= 1024
        ? `${(omittedChars / 1024).toFixed(1)} KB`
        : `${omittedChars} 字符`;
  return {
    displayText: lineText.slice(0, cap),
    truncated: true,
    omittedChars,
    omittedLabel: `… [单行超长已折叠 +${omittedSize}，复制仍保留完整原文]`,
  };
}

export interface VirtualCodeWindowInput {
  totalLines: number;
  scrollTop: number;
  viewportHeight: number;
  lineHeight?: number;
  overscan?: number;
}

export interface VirtualCodeWindow {
  /** Inclusive 0-based first rendered line index. */
  startIdx: number;
  /** Exclusive 0-based end line index (`endIdx >= startIdx`). */
  endIdx: number;
  /** Visible (non-overscanned) 1-based first line number (`0` when empty). */
  visibleStartLine: number;
  /** Visible (non-overscanned) 1-based last line number (`0` when empty). */
  visibleEndLine: number;
  /** Pixel translateY offset of `startIdx` from the top of the virtual canvas. */
  offsetTop: number;
  /** Total pixel height of all `totalLines` rows. */
  totalHeight: number;
  /** Effective sanitized row height in px. */
  lineHeight: number;
}

export interface CodeSearchOptions {
  caseSensitive?: boolean;
  regex?: boolean;
  maxMatches?: number;
}

export interface CodeSearchMatch {
  /** 0-based line index. */
  lineIdx: number;
  /** 0-based inclusive UTF-16 start offset within the line. */
  startCol: number;
  /** 0-based exclusive UTF-16 end offset within the line. */
  endCol: number;
}

export interface CodeSearchResult {
  matches: CodeSearchMatch[];
  /** Line index -> matches on that line (ordered by startCol). */
  byLine: Map<number, CodeSearchMatch[]>;
  truncated: boolean;
  invalidRegex: string | null;
}

export interface LineRangeSelection {
  /** Inclusive 1-based start line. */
  startLine: number;
  /** Inclusive 1-based end line (`>= startLine`). */
  endLine: number;
}

export interface MinimapMarker {
  /** Vertical position as a percentage `[0, 100]`. */
  topPct: number;
  /** Marker height as a percentage `(0, 100]`. */
  heightPct: number;
  kind: "match" | "active-match" | "highlight" | "selection";
  /** Target 1-based line number when clicked. */
  line: number;
}

function safeNonNegativeInt(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0;
  return Math.floor(v);
}

function safePositiveNumber(v: number | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback;
}

/**
 * Computes the exact O(1) virtualized slice window for fixed-height code rows.
 * Generous overscan (`DEFAULT_VIRTUAL_OVERSCAN_LINES = 30`, ~600px above & below)
 * keeps pre-painted DOM well ahead of fast 120Hz trackpad momentum scrolls so
 * WebKit never flashes blank tiles.
 */
export function computeVirtualCodeWindow(input: VirtualCodeWindowInput): VirtualCodeWindow {
  const totalLines = safeNonNegativeInt(input.totalLines);
  const lineHeight = Math.max(10, safePositiveNumber(input.lineHeight, DEFAULT_CODE_LINE_HEIGHT_PX));
  const viewportHeight = Math.max(lineHeight, safePositiveNumber(input.viewportHeight, 480));
  const overscan = Math.max(
    4,
    Math.min(200, Math.floor(safePositiveNumber(input.overscan, DEFAULT_VIRTUAL_OVERSCAN_LINES))),
  );

  if (totalLines === 0) {
    return {
      startIdx: 0,
      endIdx: 0,
      visibleStartLine: 0,
      visibleEndLine: 0,
      offsetTop: 0,
      totalHeight: 0,
      lineHeight,
    };
  }

  const totalHeight = totalLines * lineHeight;
  const maxScrollTop = Math.max(0, totalHeight - viewportHeight);
  const rawScrollTop = Number.isFinite(input.scrollTop) ? input.scrollTop : 0;
  const clampedScrollTop = Math.max(0, Math.min(maxScrollTop, rawScrollTop));

  const firstVisible = Math.max(0, Math.min(totalLines - 1, Math.floor(clampedScrollTop / lineHeight)));
  const visibleCount = Math.max(1, Math.ceil(viewportHeight / lineHeight));
  const lastVisible = Math.max(firstVisible, Math.min(totalLines - 1, firstVisible + visibleCount - 1));

  const startIdx = Math.max(0, firstVisible - overscan);
  const endIdx = Math.min(totalLines, lastVisible + 1 + overscan);

  return {
    startIdx,
    endIdx,
    visibleStartLine: firstVisible + 1,
    visibleEndLine: lastVisible + 1,
    offsetTop: startIdx * lineHeight,
    totalHeight,
    lineHeight,
  };
}

/**
 * Computes the monospace line-number gutter width so 1..7+ digit line numbers
 * never clip or jitter horizontally as you scroll past line 999 -> 1000.
 */
export function computeGutterWidthPx(totalLines: number, charPx = 8.2): number {
  const count = Math.max(1, safeNonNegativeInt(totalLines));
  const digits = Math.max(3, String(count).length);
  const px = safePositiveNumber(charPx, 8.2);
  return Math.max(48, Math.ceil(digits * px + 22));
}

/**
 * Computes the clamped scrollTop that vertically centers a 1-based target line.
 */
export function computeScrollTopForLine(
  line1Based: number,
  lineHeight: number,
  viewportHeight: number,
  totalLines: number,
): number {
  const count = safeNonNegativeInt(totalLines);
  if (count === 0) return 0;
  const lh = Math.max(10, safePositiveNumber(lineHeight, DEFAULT_CODE_LINE_HEIGHT_PX));
  const vh = Math.max(lh, safePositiveNumber(viewportHeight, 480));
  const clampedLine = Math.max(1, Math.min(count, Math.floor(Number.isFinite(line1Based) ? line1Based : 1)));
  const lineTop = (clampedLine - 1) * lh;
  const desired = lineTop - (vh - lh) / 2;
  const maxScrollTop = Math.max(0, count * lh - vh);
  return Math.max(0, Math.min(maxScrollTop, Math.round(desired)));
}

/**
 * Returns whether an individual line is short enough for per-token syntax highlighting.
 * Protects against single-line 2MB minified bundles stalling the main thread.
 */
export function shouldHighlightLineLength(lineText: string): boolean {
  return lineText.length > 0 && lineText.length <= MAX_LINE_HIGHLIGHT_CHARS;
}

/**
 * Normalizes a click or Shift+Click line selection against `[1, totalLines]`.
 */
export function normalizeLineSelection(
  anchorLine: number,
  targetLine: number,
  totalLines: number,
): LineRangeSelection | null {
  const count = safeNonNegativeInt(totalLines);
  if (count === 0) return null;
  const a = Math.max(1, Math.min(count, Math.floor(Number.isFinite(anchorLine) ? anchorLine : 1)));
  const b = Math.max(1, Math.min(count, Math.floor(Number.isFinite(targetLine) ? targetLine : a)));
  return a <= b ? { startLine: a, endLine: b } : { startLine: b, endLine: a };
}

/**
 * Formats a concise `path:line` or `path:start-end` reference suitable for pasting
 * directly into an AI agent prompt or terminal.
 */
export function formatLineRangeRef(filePath: string, startLine: number, endLine?: number): string {
  const cleanPath = (filePath || "").trim();
  const s = Math.max(1, safeNonNegativeInt(startLine));
  const e = endLine !== undefined ? Math.max(s, safeNonNegativeInt(endLine)) : s;
  if (!cleanPath) return e > s ? `L${s}-L${e}` : `L${s}`;
  return e > s ? `${cleanPath}:${s}-${e}` : `${cleanPath}:${s}`;
}

/**
 * Extracts exact text for a 1-based inclusive line range `[startLine, endLine]`.
 */
export function extractLineRangeText(
  lines: readonly string[],
  startLine: number,
  endLine?: number,
): string {
  if (lines.length === 0) return "";
  const s = Math.max(1, Math.min(lines.length, safeNonNegativeInt(startLine) || 1));
  const e = Math.max(s, Math.min(lines.length, safeNonNegativeInt(endLine ?? s) || s));
  return lines.slice(s - 1, e).join("\n");
}

/**
 * Safe, bounded in-file search across all lines (literal or optional regex).
 * - Rejects malformed regexes cleanly without throwing.
 * - Guards against zero-length regex infinite loops (`lastIndex += 1`).
 * - Caps total matches at `maxMatches` (`5,000`) to keep memory and render O(1).
 */
export function searchCodeLines(
  lines: readonly string[],
  rawQuery: string,
  options?: CodeSearchOptions,
): CodeSearchResult {
  const empty: CodeSearchResult = {
    matches: [],
    byLine: new Map(),
    truncated: false,
    invalidRegex: null,
  };
  if (!rawQuery || lines.length === 0) return empty;

  const caseSensitive = Boolean(options?.caseSensitive);
  const useRegex = Boolean(options?.regex);
  const maxMatches = Math.max(1, Math.min(50_000, Math.floor(options?.maxMatches ?? DEFAULT_MAX_SEARCH_MATCHES)));

  const matches: CodeSearchMatch[] = [];
  const byLine = new Map<number, CodeSearchMatch[]>();
  let truncated = false;

  if (useRegex) {
    let re: RegExp;
    try {
      re = new RegExp(rawQuery, caseSensitive ? "g" : "gi");
    } catch (err) {
      return {
        matches: [],
        byLine: new Map(),
        truncated: false,
        invalidRegex: err instanceof Error ? err.message : "无效正则表达式",
      };
    }

    for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
      const line = lines[lineIdx]!;
      if (!line) continue;
      // Avoid pathological catastrophic backtracking on single-line minified blobs
      const haystack = line.length > 20_000 ? line.slice(0, 20_000) : line;
      re.lastIndex = 0;
      let lineMatches: CodeSearchMatch[] | undefined;
      let guard = 0;
      while (guard < 2_000) {
        guard += 1;
        const m = re.exec(haystack);
        if (!m) break;
        const matchLen = m[0].length;
        if (matchLen === 0) {
          re.lastIndex += 1;
          if (re.lastIndex > haystack.length) break;
          continue;
        }
        const hit: CodeSearchMatch = {
          lineIdx,
          startCol: m.index,
          endCol: m.index + matchLen,
        };
        matches.push(hit);
        if (!lineMatches) {
          lineMatches = [];
          byLine.set(lineIdx, lineMatches);
        }
        lineMatches.push(hit);
        if (matches.length >= maxMatches) {
          truncated = true;
          return { matches, byLine, truncated, invalidRegex: null };
        }
      }
    }
    return { matches, byLine, truncated, invalidRegex: null };
  }

  const needle = caseSensitive ? rawQuery : rawQuery.toLowerCase();
  const needleLen = needle.length;
  if (needleLen === 0) return empty;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const rawLine = lines[lineIdx]!;
    if (rawLine.length < needleLen) continue;
    const boundedRaw = rawLine.length > 65_536 ? rawLine.slice(0, 65_536) : rawLine;
    const hay = caseSensitive ? boundedRaw : boundedRaw.toLowerCase();
    let pos = 0;
    let lineMatches: CodeSearchMatch[] | undefined;
    while (pos <= hay.length - needleLen) {
      const found = hay.indexOf(needle, pos);
      if (found < 0) break;
      const hit: CodeSearchMatch = {
        lineIdx,
        startCol: found,
        endCol: found + needleLen,
      };
      matches.push(hit);
      if (!lineMatches) {
        lineMatches = [];
        byLine.set(lineIdx, lineMatches);
      }
      lineMatches.push(hit);
      if (matches.length >= maxMatches) {
        truncated = true;
        return { matches, byLine, truncated, invalidRegex: null };
      }
      pos = found + needleLen;
    }
  }

  return { matches, byLine, truncated, invalidRegex: null };
}

/**
 * Downsamples search matches, external jump highlight, and user line selection
 * into bounded vertical minimap markers (`<= maxMarkers`) along the right track.
 */
export function computeMinimapMarkers(input: {
  totalLines: number;
  matches?: readonly CodeSearchMatch[];
  activeMatchIndex?: number;
  highlightRange?: LineRangeSelection | null;
  selectionRange?: LineRangeSelection | null;
  maxMarkers?: number;
}): MinimapMarker[] {
  const totalLines = safeNonNegativeInt(input.totalLines);
  if (totalLines === 0) return [];
  const maxMarkers = Math.max(16, Math.min(300, Math.floor(input.maxMarkers ?? 120)));
  const out: MinimapMarker[] = [];

  const toPct = (line1Based: number) => ((Math.max(1, Math.min(totalLines, line1Based)) - 0.5) / totalLines) * 100;

  if (input.highlightRange) {
    const s = Math.max(1, Math.min(totalLines, input.highlightRange.startLine));
    const e = Math.max(s, Math.min(totalLines, input.highlightRange.endLine));
    out.push({
      topPct: ((s - 1) / totalLines) * 100,
      heightPct: Math.max(1.2, ((e - s + 1) / totalLines) * 100),
      kind: "highlight",
      line: s,
    });
  }

  if (input.selectionRange) {
    const s = Math.max(1, Math.min(totalLines, input.selectionRange.startLine));
    const e = Math.max(s, Math.min(totalLines, input.selectionRange.endLine));
    out.push({
      topPct: ((s - 1) / totalLines) * 100,
      heightPct: Math.max(1.2, ((e - s + 1) / totalLines) * 100),
      kind: "selection",
      line: s,
    });
  }

  const matches = input.matches ?? [];
  if (matches.length > 0) {
    const activeIdx =
      typeof input.activeMatchIndex === "number" &&
      input.activeMatchIndex >= 0 &&
      input.activeMatchIndex < matches.length
        ? input.activeMatchIndex
        : -1;
    const activeMatch = activeIdx >= 0 ? matches[activeIdx] : undefined;

    // Bucket by rounded 0.8% vertical slots to avoid overlapping duplicate ticks
    const seenBuckets = new Set<number>();
    const budget = Math.max(8, maxMarkers - out.length - (activeMatch ? 1 : 0));
    const step = matches.length > budget ? matches.length / budget : 1;
    for (let cursor = 0; cursor < matches.length; cursor += step) {
      const m = matches[Math.floor(cursor)]!;
      const line1 = m.lineIdx + 1;
      const pct = toPct(line1);
      const bucket = Math.round(pct * 1.25);
      if (seenBuckets.has(bucket)) continue;
      seenBuckets.add(bucket);
      out.push({
        topPct: pct,
        heightPct: 1,
        kind: "match",
        line: line1,
      });
      if (seenBuckets.size >= budget) break;
    }

    if (activeMatch) {
      const line1 = activeMatch.lineIdx + 1;
      out.push({
        topPct: toPct(line1),
        heightPct: 1.6,
        kind: "active-match",
        line: line1,
      });
    }
  }

  return out;
}

/**
 * Parses a Go-to-Line input such as `"42"`, `":42"`, `"L42"`, or `"42-50"`.
 */
export function parseGoToLineInput(
  raw: string,
  totalLines: number,
): LineRangeSelection | null {
  const count = safeNonNegativeInt(totalLines);
  if (count === 0) return null;
  const cleaned = (raw || "").trim().replace(/^[:#lL]+/, "");
  if (!cleaned) return null;
  const m = /^(\d+)(?:\s*[-–:]\s*[lL]?(\d+))?$/.exec(cleaned);
  if (!m) return null;
  const start = Number.parseInt(m[1]!, 10);
  const end = m[2] ? Number.parseInt(m[2], 10) : start;
  if (!Number.isFinite(start) || start <= 0) return null;
  return normalizeLineSelection(start, Number.isFinite(end) && end > 0 ? end : start, count);
}

// ---------------------------------------------------------------------------
// Bounded LRU scroll-position memory across file tab switches
// ---------------------------------------------------------------------------

const fileScrollMemory = new Map<string, number>();

export function rememberFileScrollTop(fileKey: string, scrollTop: number): void {
  const key = (fileKey || "").trim();
  if (!key || !Number.isFinite(scrollTop)) return;
  const clamped = Math.max(0, Math.round(scrollTop));
  if (fileScrollMemory.has(key)) {
    fileScrollMemory.delete(key);
  }
  fileScrollMemory.set(key, clamped);
  while (fileScrollMemory.size > MAX_SCROLL_MEMORY_ENTRIES) {
    const oldest = fileScrollMemory.keys().next().value;
    if (oldest === undefined) break;
    fileScrollMemory.delete(oldest);
  }
}

export function readFileScrollTop(fileKey: string): number | null {
  const key = (fileKey || "").trim();
  if (!key) return null;
  const val = fileScrollMemory.get(key);
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

export function clearFileScrollMemoryForTest(): void {
  fileScrollMemory.clear();
}

// ---------------------------------------------------------------------------
// Soft-wrap virtualization window + O(1) logical copy planner
// ---------------------------------------------------------------------------

/** Overscan line count above & below the visible viewport in soft-wrap mode. */
export const DEFAULT_SOFT_WRAP_OVERSCAN_LINES = 50;
/** Hard cap on simultaneously mounted soft-wrap DOM rows so 100k-line files never freeze WebKit. */
export const MAX_SOFT_WRAP_WINDOW_LINES = 240;

export interface SoftWrapVirtualWindowInput {
  totalLines: number;
  scrollTop: number;
  viewportHeight: number;
  estimatedLineHeight?: number;
  overscan?: number;
  maxWindowLines?: number;
  /** Optional 1-based anchor line (e.g. Go-to-Line or active search hit) guaranteed inside the window. */
  anchorLine?: number | null;
}

export interface SoftWrapVirtualWindow {
  startIdx: number;
  endIdx: number;
  topSpacerPx: number;
  bottomSpacerPx: number;
  estimatedTotalHeight: number;
}

/**
 * Computes a strictly bounded O(1) rendered line slice for soft-wrap mode so even 100,000-line
 * files never mount more than `maxWindowLines` (default 240) DOM rows at once.
 */
export function computeSoftWrapVirtualWindow(
  input: SoftWrapVirtualWindowInput,
): SoftWrapVirtualWindow {
  const totalLines = safeNonNegativeInt(input.totalLines);
  const estHeight = Math.max(
    12,
    safePositiveNumber(input.estimatedLineHeight, DEFAULT_CODE_LINE_HEIGHT_PX),
  );
  const viewportHeight = Math.max(estHeight, safePositiveNumber(input.viewportHeight, 480));
  const overscan = Math.max(
    8,
    Math.min(120, Math.floor(safePositiveNumber(input.overscan, DEFAULT_SOFT_WRAP_OVERSCAN_LINES))),
  );
  const maxWindow = Math.max(
    40,
    Math.floor(safePositiveNumber(input.maxWindowLines, MAX_SOFT_WRAP_WINDOW_LINES)),
  );

  if (totalLines === 0) {
    return {
      startIdx: 0,
      endIdx: 0,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      estimatedTotalHeight: 0,
    };
  }

  if (totalLines <= maxWindow) {
    return {
      startIdx: 0,
      endIdx: totalLines,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      estimatedTotalHeight: totalLines * estHeight,
    };
  }

  const estimatedTotalHeight = totalLines * estHeight;
  const rawScrollTop = Number.isFinite(input.scrollTop) ? input.scrollTop : 0;
  const maxScrollTop = Math.max(0, estimatedTotalHeight - viewportHeight);
  const clampedTop = Math.max(0, Math.min(maxScrollTop, rawScrollTop));

  const visibleCount = Math.max(1, Math.ceil(viewportHeight / estHeight));
  let firstVisible = Math.max(0, Math.min(totalLines - 1, Math.floor(clampedTop / estHeight)));
  if (typeof input.anchorLine === "number" && Number.isFinite(input.anchorLine) && input.anchorLine >= 1) {
    const anchorIdx = Math.max(0, Math.min(totalLines - 1, Math.floor(input.anchorLine) - 1));
    if (anchorIdx < firstVisible - overscan || anchorIdx > firstVisible + visibleCount + overscan) {
      firstVisible = Math.max(0, anchorIdx - Math.floor(visibleCount / 2));
    }
  }

  let startIdx = Math.max(0, firstVisible - overscan);
  let endIdx = Math.min(totalLines, firstVisible + visibleCount + overscan);
  if (endIdx - startIdx > maxWindow) {
    const center = Math.min(totalLines - 1, firstVisible + Math.floor(visibleCount / 2));
    startIdx = Math.max(0, center - Math.floor(maxWindow / 2));
    endIdx = Math.min(totalLines, startIdx + maxWindow);
    if (endIdx - startIdx < maxWindow) {
      startIdx = Math.max(0, endIdx - maxWindow);
    }
  }

  return {
    startIdx,
    endIdx,
    topSpacerPx: startIdx * estHeight,
    bottomSpacerPx: Math.max(0, totalLines - endIdx) * estHeight,
    estimatedTotalHeight,
  };
}

export type CodeViewerCopyPlan =
  | { kind: "native-dom" }
  | { kind: "logical-lines"; startLine: number; endLine: number; lineCount: number; text: string };

/**
 * Decides whether a copy command inside read-only `VirtualizedCodeViewer` should bypass DOM
 * selection serialization (`window.getSelection().toString()`) and copy directly from the raw
 * `lines` array in O(N) string join (zero WebKit TextIterator layout stall).
 */
export function resolveCodeViewerCopyPlan(input: {
  lines: readonly string[];
  allSelected: boolean;
  selection: LineRangeSelection | null;
  hasNativeDomSelection: boolean;
}): CodeViewerCopyPlan {
  const { lines, allSelected, selection, hasNativeDomSelection } = input;
  if (lines.length === 0) return { kind: "native-dom" };
  if (allSelected) {
    return {
      kind: "logical-lines",
      startLine: 1,
      endLine: lines.length,
      lineCount: lines.length,
      text: lines.join("\n"),
    };
  }
  if (!hasNativeDomSelection && selection) {
    const startLine = Math.max(1, Math.min(lines.length, Math.floor(selection.startLine)));
    const endLine = Math.max(startLine, Math.min(lines.length, Math.floor(selection.endLine)));
    return {
      kind: "logical-lines",
      startLine,
      endLine,
      lineCount: endLine - startLine + 1,
      text: extractLineRangeText(lines, startLine, endLine),
    };
  }
  return { kind: "native-dom" };
}
