import {
  Fragment, memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type ClipboardEvent as ReactClipboardEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode,
} from "react";
import { ArrowUp, ChevronDown, ChevronUp, Copy, Hash, Lock, Search, WrapText, X } from "lucide-react";
import { FileLineQuoteAction, type FileLineQuoteEvent } from "./FileLineQuoteAction";
import { copyToClipboard, detectPlatform } from "../lib/bridge";
import { useImeKeyGuard } from "../lib/composerKeys";
import {
  isAnyPaneFindOpen,
  isPaneElementActive,
  PANE_FIND_EVENT,
  pushFocusRestore,
  registerActivePaneFind,
  type PaneFindEventDetail,
} from "../lib/paneFind";
import { IS_MAC } from "../shell/shortcuts";
import {
  computeGutterWidthPx,
  computeMinimapMarkers,
  computeScrollTopForLine,
  computeSoftWrapVirtualWindow,
  computeVirtualCodeWindow,
  DEFAULT_CODE_LINE_HEIGHT_PX,
  DEFAULT_VIRTUAL_OVERSCAN_LINES,
  extractLineRangeText,
  formatLineRangeRef,
  MAX_SOFT_WRAP_WINDOW_LINES,
  normalizeLineSelection,
  parseGoToLineInput,
  readFileScrollTop,
  rememberFileScrollTop,
  resolveCodeViewerCopyPlan,
  MAX_RENDERED_CODE_LINE_CHARS,
  searchCodeLines,
  shouldHighlightLineLength,
  truncateDisplayCodeLine,
  type CodeSearchMatch,
  type LineRangeSelection,
} from "../lib/codeViewerModel";
import {
  renderSyntaxTokens,
  tokenizeCodeLines,
  type CodeLanguage,
  type SyntaxToken,
} from "../lib/syntaxHighlight";
import { useToast } from "./PocketUI";
import "../styles/code-viewer.css";

const TOP_PAD_PX = 10;
const BOTTOM_PAD_PX = 24;
const WRAP_CHUNK_SIZE = 100;

const LANG_DISPLAY: Record<CodeLanguage, string> = {
  js: "JavaScript",
  ts: "TypeScript",
  py: "Python",
  rust: "Rust",
  go: "Go",
  c: "C/C++",
  java: "Java/JVM",
  swift: "Swift",
  json: "JSON",
  html: "HTML/XML",
  css: "CSS",
  sh: "Shell",
  yaml: "YAML",
  toml: "TOML",
  sql: "SQL",
  md: "Markdown",
  plain: "Plain Text",
};

export interface VirtualizedCodeViewerProps {
  /** Stable identifier used for scroll-position restoration across tab switches. */
  fileKey: string;
  /** File path displayed in `path:line` reference copies. */
  filePath: string;
  /** Pre-split lines of the document. */
  lines: readonly string[];
  /** Detected syntax highlighting language. */
  codeLang: CodeLanguage;
  /** Optional pre-tokenized lines when `shouldUseRichCodeLines` enabled full-file lexing. */
  tokenizedLines?: readonly (readonly SyntaxToken[])[];
  /** Optional external 1-based start line highlight (e.g. jump from chat/diagnostics). */
  highlightStartLine?: number;
  /** Optional external 1-based inclusive end line highlight. */
  highlightEndLine?: number;
  /** Optional double-click handler to seamlessly switch from read-only source into editing at exact line/col. */
  onDoubleClickLine?: (target: { lineNumber: number; column: number; scrollTop: number }) => void;
  /** Optional explicit read-only explanation shown in the status bar when inline editing is unavailable. */
  readOnlyReason?: string | null;
  /** Optional handler invoked when the user clicks "引用到对话" on a selected line range or code snippet. */
  onQuoteToChat?: (quote: FileLineQuoteEvent) => void;
}

/**
 * Renders syntax tokens overlaid with search match `<mark>` spans without losing
 * syntax highlighting colors on matched segments.
 */
export function renderTokensWithMatches(
  lineText: string,
  tokens: readonly SyntaxToken[] | undefined,
  lineMatches: readonly CodeSearchMatch[] | undefined,
  activeMatch: CodeSearchMatch | undefined,
): ReactNode {
  if (!lineMatches || lineMatches.length === 0) {
    return tokens ? renderSyntaxTokens(tokens) : lineText || " ";
  }

  const effectiveTokens: readonly SyntaxToken[] =
    tokens && tokens.length > 0 ? tokens : [{ kind: "plain", text: lineText }];

  const out: ReactNode[] = [];
  let charOffset = 0;
  let mIdx = 0;
  let keyCounter = 0;

  for (let t = 0; t < effectiveTokens.length; t += 1) {
    const tok = effectiveTokens[t]!;
    const tokStart = charOffset;
    const tokEnd = charOffset + tok.text.length;
    charOffset = tokEnd;
    if (!tok.text) continue;

    while (mIdx < lineMatches.length && lineMatches[mIdx]!.endCol <= tokStart) {
      mIdx += 1;
    }

    let cursor = tokStart;
    let localM = mIdx;
    while (localM < lineMatches.length) {
      const m = lineMatches[localM]!;
      if (m.startCol >= tokEnd) break;

      if (m.startCol > cursor) {
        const plainSlice = tok.text.slice(cursor - tokStart, m.startCol - tokStart);
        keyCounter += 1;
        out.push(
          tok.kind === "plain" ? (
            <Fragment key={keyCounter}>{plainSlice}</Fragment>
          ) : (
            <span key={keyCounter} className={`tok-${tok.kind}`}>
              {plainSlice}
            </span>
          ),
        );
      }

      const ovStart = Math.max(cursor, m.startCol);
      const ovEnd = Math.min(tokEnd, m.endCol);
      if (ovEnd > ovStart) {
        const hitSlice = tok.text.slice(ovStart - tokStart, ovEnd - tokStart);
        const isActive =
          activeMatch !== undefined &&
          activeMatch.lineIdx === m.lineIdx &&
          activeMatch.startCol === m.startCol &&
          activeMatch.endCol === m.endCol;
        keyCounter += 1;
        out.push(
          <mark
            key={keyCounter}
            className={`cv-match${isActive ? " is-active" : ""}${tok.kind !== "plain" ? ` tok-${tok.kind}` : ""}`}
          >
            {hitSlice}
          </mark>,
        );
        cursor = ovEnd;
      }

      if (m.endCol <= tokEnd) {
        localM += 1;
      } else {
        break;
      }
    }

    if (cursor < tokEnd) {
      const tailSlice = tok.text.slice(cursor - tokStart);
      keyCounter += 1;
      out.push(
        tok.kind === "plain" ? (
          <Fragment key={keyCounter}>{tailSlice}</Fragment>
        ) : (
          <span key={keyCounter} className={`tok-${tok.kind}`}>
            {tailSlice}
          </span>
        ),
      );
    }
  }

  return out.length > 0 ? out : " ";
}

function renderFoldedCodeRow(
  lineText: string,
  tokens: readonly SyntaxToken[] | undefined,
  lineMatches: readonly CodeSearchMatch[] | undefined,
  activeMatch: CodeSearchMatch | undefined,
): ReactNode {
  const folded = truncateDisplayCodeLine(lineText, MAX_RENDERED_CODE_LINE_CHARS);
  if (!folded.truncated) {
    return renderTokensWithMatches(lineText, tokens, lineMatches, activeMatch);
  }
  const clampedMatches = lineMatches
    ?.filter((m) => m.startCol < MAX_RENDERED_CODE_LINE_CHARS)
    .map((m) =>
      m.endCol <= MAX_RENDERED_CODE_LINE_CHARS
        ? m
        : { ...m, endCol: MAX_RENDERED_CODE_LINE_CHARS },
    );
  return (
    <>
      {renderTokensWithMatches(folded.displayText, undefined, clampedMatches, activeMatch)}
      <span className="cv-long-line-pill" data-testid="cv-long-line-pill">
        {folded.omittedLabel}
      </span>
    </>
  );
}

/** Strips trailing `\r` from CRLF lines so `$` regex searches and token offsets match cleanly. */
export function normalizeCodeViewerLines(lines: readonly string[]): readonly string[] {
  let hasCr = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i]!.endsWith("\r")) {
      hasCr = true;
      break;
    }
  }
  if (!hasCr) return lines;
  return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

/**
 * Matches the primary Find/Go-to-Line modifier across Desktop and Web/H5.
 * On macOS Web/H5 (`h5-macos` or browser-detected macOS), allows either `Meta` or `Ctrl`
 * so users can trigger in-file Find cleanly even when the host browser intercepts one combo.
 */
export function isCodeViewerModShortcut(
  ev: Pick<KeyboardEvent, "metaKey" | "ctrlKey">,
  platform: string,
  isMac = IS_MAC,
): boolean {
  const macHost = isMac || platform === "macos" || platform === "h5-macos";
  if (platform === "h5-macos" || (macHost && platform !== "macos")) {
    return (ev.metaKey || ev.ctrlKey) && !(ev.metaKey && ev.ctrlKey);
  }
  return macHost ? ev.metaKey && !ev.ctrlKey : ev.ctrlKey && !ev.metaKey;
}

/**
 * Computes a 1-based column estimate inside a rendered code row from a double-click mouse event.
 * Uses native caret hit-testing when available and falls back cleanly to column 1.
 */
function resolveDoubleClickColumnInRow(ev: ReactMouseEvent<HTMLDivElement>, lineLen: number): number {
  const rowEl = ev.currentTarget;
  const maxCol = Math.max(1, lineLen + 1);
  if (typeof document === "undefined") return 1;
  try {
    let targetNode: Node | null = null;
    let targetOffset = 0;
    const doc = document as Document & {
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
    };
    if (typeof doc.caretPositionFromPoint === "function") {
      const pos = doc.caretPositionFromPoint(ev.clientX, ev.clientY);
      if (pos && rowEl.contains(pos.offsetNode)) {
        targetNode = pos.offsetNode;
        targetOffset = pos.offset;
      }
    } else if (typeof doc.caretRangeFromPoint === "function") {
      const range = doc.caretRangeFromPoint(ev.clientX, ev.clientY);
      if (range && rowEl.contains(range.startContainer)) {
        targetNode = range.startContainer;
        targetOffset = range.startOffset;
      }
    }
    if (targetNode) {
      const range = document.createRange();
      range.selectNodeContents(rowEl);
      range.setEnd(targetNode, targetOffset);
      const col = range.toString().length + 1;
      return Math.max(1, Math.min(maxCol, col));
    }
  } catch {
    // ignore caret hit-test errors in headless/synthetic events
  }
  return 1;
}

/**
 * Zero-flicker virtualized text & code viewer.
 *
 * Eliminates macOS WKWebView trackpad scroll white-flashing by:
 * 1. Mounting ONLY the visible window (`~35` rows + `30` overscan above/below) instead
 *    of 1,500-5,000 rows simultaneously.
 * 2. Replacing per-line `position: sticky` (which spawned 1,500+ CoreAnimation layers)
 *    with a SINGLE sticky `.cv-gutter-col` layer in unwrapped mode (and zero sticky layers
 *    in soft-wrap mode).
 * 3. Coalescing scroll updates on `requestAnimationFrame` with `contain: strict` and
 *    subpixel-measured row height matching the active `--ts` font scale.
 */
export const VirtualizedCodeViewer = memo(function VirtualizedCodeViewer({
  fileKey,
  filePath,
  lines,
  codeLang,
  tokenizedLines,
  highlightStartLine,
  highlightEndLine,
  onDoubleClickLine,
  readOnlyReason,
  onQuoteToChat,
}: VirtualizedCodeViewerProps) {
  const toast = useToast();
  const findRegId = useId();
  const findIme = useImeKeyGuard();
  const gotoIme = useImeKeyGuard();
  const platform = useMemo(() => detectPlatform(), []);
  const normalizedLines = useMemo(() => normalizeCodeViewerLines(lines), [lines]);
  const totalLines = normalizedLines.length;

  const shellRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const probeRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const gotoInputRef = useRef<HTMLInputElement>(null);
  const restoreFindFocusRef = useRef<(() => void) | null>(null);
  const rafScrollRef = useRef<number | null>(null);
  const restoredForKeyRef = useRef<string>("");
  const lastAppliedHighlightRef = useRef<string>("");

  const [lineHeight, setLineHeight] = useState<number>(DEFAULT_CODE_LINE_HEIGHT_PX);
  const [viewportHeight, setViewportHeight] = useState<number>(560);
  const [scrollTop, setScrollTop] = useState<number>(() => readFileScrollTop(fileKey) ?? 0);
  const [softWrap, setSoftWrap] = useState<boolean>(false);
  const [wrapScrolledPastTop, setWrapScrolledPastTop] = useState<boolean>(false);

  const softWrapRef = useRef(softWrap);
  softWrapRef.current = softWrap;
  const viewportHeightRef = useRef(viewportHeight);
  viewportHeightRef.current = viewportHeight;

  // Reading enhancements: Find, Go-to-Line, Line-Range Selection
  const [findOpen, setFindOpen] = useState<boolean>(false);
  const [findQuery, setFindQuery] = useState<string>("");
  const [findCase, setFindCase] = useState<boolean>(false);
  const [findRegex, setFindRegex] = useState<boolean>(false);
  const [activeMatchIdx, setActiveMatchIdx] = useState<number>(0);

  const [gotoOpen, setGotoOpen] = useState<boolean>(false);
  const [gotoText, setGotoText] = useState<string>("");
  const [jumpPulseLine, setJumpPulseLine] = useState<number | null>(null);

  const [selection, setSelection] = useState<LineRangeSelection | null>(null);
  const [logicalAllSelected, setLogicalAllSelected] = useState<boolean>(false);
  const selectionAnchorRef = useRef<number | null>(null);

  // Reset per-file transient state when switching files
  useEffect(() => {
    setSelection(null);
    setLogicalAllSelected(false);
    selectionAnchorRef.current = null;
    setJumpPulseLine(null);
    setActiveMatchIdx(0);
    setWrapScrolledPastTop(false);
    restoredForKeyRef.current = "";
    lastAppliedHighlightRef.current = "";
  }, [fileKey]);

  // Measure actual monospace row height (adapts cleanly to `--ts` font scaling)
  useEffect(() => {
    const probe = probeRef.current;
    if (!probe) return;
    const measure = () => {
      const h = probe.getBoundingClientRect().height;
      if (Number.isFinite(h) && h >= 12 && h <= 64) {
        const rounded = Math.round(h * 100) / 100;
        setLineHeight((prev) => (Math.abs(prev - rounded) > 0.25 ? rounded : prev));
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(probe);
    return () => ro.disconnect();
  }, []);

  // Measure scroller viewport height
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const update = () => {
      if (el.clientHeight > 0) {
        setViewportHeight((prev) => (Math.abs(prev - el.clientHeight) > 1 ? el.clientHeight : prev));
      }
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Cancel any pending scroll rAF on unmount
  useEffect(() => {
    return () => {
      if (rafScrollRef.current !== null) {
        cancelAnimationFrame(rafScrollRef.current);
        rafScrollRef.current = null;
      }
    };
  }, []);

  const externalHighlight = useMemo<LineRangeSelection | null>(() => {
    if (highlightStartLine === undefined || totalLines === 0) return null;
    return normalizeLineSelection(highlightStartLine, highlightEndLine ?? highlightStartLine, totalLines);
  }, [highlightEndLine, highlightStartLine, totalLines]);

  const scrollToLine = useCallback(
    (line1Based: number, pulse = false) => {
      const el = scrollerRef.current;
      if (!el || totalLines === 0) return;
      const clamped = Math.max(1, Math.min(totalLines, Math.floor(line1Based)));
      if (softWrap) {
        const rowEl = el.querySelector<HTMLElement>(`[data-cv-line="${clamped}"]`);
        if (rowEl) {
          rowEl.scrollIntoView({ block: "center" });
        } else {
          const approx = computeScrollTopForLine(clamped, lineHeight, el.clientHeight || viewportHeight, totalLines);
          el.scrollTop = approx;
          setScrollTop(approx);
        }
      } else {
        const targetTop = computeScrollTopForLine(
          clamped,
          lineHeight,
          el.clientHeight || viewportHeight,
          totalLines,
        );
        el.scrollTop = targetTop;
        setScrollTop(targetTop);
        rememberFileScrollTop(fileKey, targetTop);
      }
      if (pulse) {
        setJumpPulseLine(clamped);
        setTimeout(() => {
          setJumpPulseLine((cur) => (cur === clamped ? null : cur));
        }, 1200);
      }
    },
    [fileKey, lineHeight, softWrap, totalLines, viewportHeight],
  );

  const scrollToLineRef = useRef(scrollToLine);
  scrollToLineRef.current = scrollToLine;

  // Restore saved scroll position OR jump to external `highlightStartLine` ONCE per target
  // (never yank scroll back when opening Find or resizing the pane).
  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el || totalLines === 0) return;
    if (highlightStartLine !== undefined) {
      const hlSig = `${fileKey}:${highlightStartLine}:${highlightEndLine ?? highlightStartLine}`;
      if (lastAppliedHighlightRef.current !== hlSig) {
        const targetTop = computeScrollTopForLine(
          highlightStartLine,
          lineHeight,
          el.clientHeight || viewportHeight,
          totalLines,
        );
        el.scrollTop = targetTop;
        setScrollTop(targetTop);
        lastAppliedHighlightRef.current = hlSig;
        restoredForKeyRef.current = fileKey;
      }
      return;
    }
    lastAppliedHighlightRef.current = "";
    if (restoredForKeyRef.current !== fileKey) {
      const saved = readFileScrollTop(fileKey);
      const nextTop = saved ?? 0;
      el.scrollTop = nextTop;
      setScrollTop(nextTop);
      restoredForKeyRef.current = fileKey;
    }
  }, [fileKey, highlightEndLine, highlightStartLine, lineHeight, totalLines, viewportHeight]);

  // Search computation
  const searchResult = useMemo(
    () =>
      findOpen && findQuery
        ? searchCodeLines(normalizedLines, findQuery, { caseSensitive: findCase, regex: findRegex })
        : { matches: [], byLine: new Map<number, CodeSearchMatch[]>(), truncated: false, invalidRegex: null },
    [findCase, findOpen, findQuery, findRegex, normalizedLines],
  );

  // Reset activeMatchIdx ONLY when search query/flags/matches change (preserve across resize & wrap toggle)
  useEffect(() => {
    if (!findOpen || !findQuery || searchResult.matches.length === 0) {
      setActiveMatchIdx(0);
      return;
    }
    setActiveMatchIdx(0);
    const first = searchResult.matches[0];
    if (first) scrollToLineRef.current(first.lineIdx + 1, false);
  }, [findCase, findOpen, findQuery, findRegex, searchResult.matches]);

  const activeMatch =
    searchResult.matches.length > 0
      ? searchResult.matches[activeMatchIdx % searchResult.matches.length]
      : undefined;

  const stepMatch = useCallback(
    (delta: 1 | -1) => {
      const count = searchResult.matches.length;
      if (count === 0) return;
      const nextIdx = (activeMatchIdx + delta + count) % count;
      setActiveMatchIdx(nextIdx);
      const hit = searchResult.matches[nextIdx];
      if (hit) scrollToLine(hit.lineIdx + 1, false);
    },
    [activeMatchIdx, scrollToLine, searchResult.matches],
  );

  const findOpenRef = useRef(findOpen);
  findOpenRef.current = findOpen;
  const stepMatchRef = useRef(stepMatch);
  stepMatchRef.current = stepMatch;

  const openFindBar = useCallback((seedQuery?: string) => {
    if (!restoreFindFocusRef.current && typeof document !== "undefined") {
      const activeEl = document.activeElement;
      if (activeEl !== findInputRef.current) {
        restoreFindFocusRef.current = pushFocusRestore(activeEl);
      }
    }
    if (seedQuery) {
      setFindQuery(seedQuery);
    }
    setGotoOpen(false);
    setFindOpen(true);
    requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
  }, []);

  const closeFindBar = useCallback(() => {
    setFindOpen(false);
    const restore = restoreFindFocusRef.current;
    restoreFindFocusRef.current = null;
    if (restore) {
      restore();
    } else {
      shellRef.current?.focus();
    }
  }, []);

  const openGotoBar = useCallback(() => {
    setFindOpen(false);
    setGotoOpen(true);
    setGotoText("");
    requestAnimationFrame(() => {
      gotoInputRef.current?.focus();
    });
  }, []);

  // Register active Find bar globally so Mod+G / Mod+Shift+G navigate matches.
  useEffect(() => {
    if (!findOpen) return;
    return registerActivePaneFind(`code-viewer:${findRegId}`);
  }, [findOpen, findRegId]);

  // Restore captured focus if unmounted while Find bar is open.
  useEffect(() => {
    return () => {
      const restore = restoreFindFocusRef.current;
      restoreFindFocusRef.current = null;
      restore?.();
    };
  }, []);

  // Unified PANE_FIND_EVENT listener (replaces local Mod+F capture and wires Mod+G / Mod+Shift+G).
  useEffect(() => {
    const onPaneFind = (ev: Event) => {
      const detail = (ev as CustomEvent<PaneFindEventDetail>).detail;
      if (!detail) return;
      if (!isPaneElementActive(shellRef.current)) return;
      if (detail.action === "open") {
        openFindBar(detail.seedQuery);
      } else if (detail.action === "next") {
        if (findOpenRef.current) stepMatchRef.current(1);
      } else if (detail.action === "prev") {
        if (findOpenRef.current) stepMatchRef.current(-1);
      } else if (detail.action === "close") {
        if (findOpenRef.current) closeFindBar();
      }
    };
    window.addEventListener(PANE_FIND_EVENT, onPaneFind);
    return () => window.removeEventListener(PANE_FIND_EVENT, onPaneFind);
  }, [closeFindBar, openFindBar]);

  // Scoped Ctrl+G Go-to-Line keyboard listener (frees Mod+G for Find Next across all views).
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.keyCode === 229 || ev.key === "Process") return;
      const isCtrlG = ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey && ev.key.toLowerCase() === "g";
      if (!isCtrlG) return;
      // On non-Mac, Ctrl+G equals Mod+G: let Find Next handle it whenever a find bar is open.
      if (!IS_MAC && isAnyPaneFindOpen()) return;
      const shell = shellRef.current;
      if (!isPaneElementActive(shell)) return;
      const active = document.activeElement as HTMLElement | null;
      const inOwnShell = active !== null && shell !== null && shell.contains(active);
      const inOtherInput =
        !inOwnShell &&
        active !== null &&
        (active.tagName === "INPUT" ||
          active.tagName === "TEXTAREA" ||
          active.isContentEditable);
      if (inOtherInput) return;
      // Only claim shortcut if focused inside this file pane or on neutral body
      const paneEl = shell?.closest(".v3-pane");
      if (!inOwnShell && active !== document.body && !(paneEl && active && paneEl.contains(active))) {
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      openGotoBar();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [openGotoBar]);

  const handleShellKeyDown = useCallback(
    (ev: ReactKeyboardEvent<HTMLDivElement>) => {
      const targetEl = ev.target as HTMLElement | null;
      const inOverlayInput =
        targetEl !== null &&
        (targetEl.tagName === "INPUT" || targetEl.tagName === "TEXTAREA" || targetEl.isContentEditable);
      const mod = ev.metaKey || ev.ctrlKey;
      const lower = ev.key.toLowerCase();

      if (!inOverlayInput && mod && !ev.altKey && !ev.shiftKey && lower === "a" && totalLines > 0) {
        ev.preventDefault();
        ev.stopPropagation();
        try {
          window.getSelection()?.removeAllRanges();
        } catch {
          // ignore
        }
        setLogicalAllSelected(true);
        setSelection({ startLine: 1, endLine: totalLines });
        toast(`已逻辑全选全部 ${totalLines} 行（按 ${IS_MAC ? "⌘C" : "Ctrl+C"} 极速复制）`);
        return;
      }

      if (!inOverlayInput && mod && !ev.altKey && !ev.shiftKey && lower === "c") {
        const domSel = typeof window !== "undefined" ? window.getSelection() : null;
        const hasNativeDomSelection = Boolean(domSel && !domSel.isCollapsed && domSel.rangeCount > 0);
        const plan = resolveCodeViewerCopyPlan({
          lines: normalizedLines,
          allSelected: logicalAllSelected,
          selection,
          hasNativeDomSelection,
        });
        if (plan.kind === "logical-lines") {
          ev.preventDefault();
          ev.stopPropagation();
          void copyToClipboard(plan.text).then((ok) =>
            toast(
              ok
                ? logicalAllSelected
                  ? `已复制全部 ${plan.lineCount} 行`
                  : `已复制第 ${plan.startLine}–${plan.endLine} 行`
                : "复制失败",
              !ok,
            ),
          );
          return;
        }
      }

      if (ev.key === "Escape") {
        if (findOpen) {
          ev.stopPropagation();
          closeFindBar();
        } else if (gotoOpen) {
          ev.stopPropagation();
          setGotoOpen(false);
          shellRef.current?.focus();
        } else if (selection || logicalAllSelected) {
          ev.stopPropagation();
          setLogicalAllSelected(false);
          setSelection(null);
          selectionAnchorRef.current = null;
        }
      }
    },
    [closeFindBar, findOpen, gotoOpen, logicalAllSelected, normalizedLines, selection, toast, totalLines],
  );

  const handleShellCopy = useCallback(
    (ev: ReactClipboardEvent<HTMLDivElement>) => {
      const targetEl = ev.target as HTMLElement | null;
      if (targetEl && (targetEl.tagName === "INPUT" || targetEl.tagName === "TEXTAREA" || targetEl.isContentEditable)) {
        return;
      }
      const domSel = typeof window !== "undefined" ? window.getSelection() : null;
      const hasNativeDomSelection = Boolean(domSel && !domSel.isCollapsed && domSel.rangeCount > 0);
      const plan = resolveCodeViewerCopyPlan({
        lines: normalizedLines,
        allSelected: logicalAllSelected,
        selection,
        hasNativeDomSelection,
      });
      if (plan.kind !== "logical-lines") return;
      ev.preventDefault();
      ev.stopPropagation();
      void copyToClipboard(plan.text).then((ok) =>
        toast(
          ok
            ? logicalAllSelected
              ? `已复制全部 ${plan.lineCount} 行`
              : `已复制第 ${plan.startLine}–${plan.endLine} 行`
            : "复制失败",
          !ok,
        ),
      );
    },
    [logicalAllSelected, normalizedLines, selection, toast],
  );

  // Coalesced rAF scroll handler -> zero wasted React renders per subpixel
  const handleScroll = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    if (rafScrollRef.current !== null) return;
    rafScrollRef.current = requestAnimationFrame(() => {
      rafScrollRef.current = null;
      const cur = scrollerRef.current;
      if (!cur) return;
      const nextTop = Math.max(0, cur.scrollTop);
      rememberFileScrollTop(fileKey, nextTop);
      if (softWrapRef.current) {
        const pastTop = nextTop > viewportHeightRef.current * 0.75;
        setWrapScrolledPastTop((prev) => (prev === pastTop ? prev : pastTop));
        if (totalLines > MAX_SOFT_WRAP_WINDOW_LINES) {
          setScrollTop((prev) => (Math.abs(prev - nextTop) >= 1 ? nextTop : prev));
        }
        return;
      }
      setScrollTop((prev) => (Math.abs(prev - nextTop) >= 1 ? nextTop : prev));
    });
  }, [fileKey, totalLines]);

  const handleLineNumberClick = useCallback(
    (line1Based: number, ev: ReactMouseEvent<HTMLButtonElement>) => {
      if (ev.shiftKey && selectionAnchorRef.current !== null) {
        setSelection(normalizeLineSelection(selectionAnchorRef.current, line1Based, totalLines));
      } else if (
        selection &&
        selection.startLine === line1Based &&
        selection.endLine === line1Based
      ) {
        setSelection(null);
        selectionAnchorRef.current = null;
      } else {
        selectionAnchorRef.current = line1Based;
        setSelection({ startLine: line1Based, endLine: line1Based });
      }
    },
    [selection, totalLines],
  );

  const handleCopySelectionText = useCallback(async () => {
    if (!selection) return;
    const snippet = extractLineRangeText(normalizedLines, selection.startLine, selection.endLine);
    const ok = await copyToClipboard(snippet);
    toast(
      ok
        ? `已复制第 ${selection.startLine}${selection.endLine > selection.startLine ? `–${selection.endLine}` : ""} 行代码`
        : "复制失败",
      !ok,
    );
  }, [normalizedLines, selection, toast]);

  const handleCopySelectionRef = useCallback(async () => {
    if (!selection) return;
    const ref = formatLineRangeRef(filePath, selection.startLine, selection.endLine);
    const ok = await copyToClipboard(ref);
    toast(ok ? `已复制引用：${ref}` : "复制失败", !ok);
  }, [filePath, selection, toast]);

  const submitGoto = useCallback(() => {
    const parsed = parseGoToLineInput(gotoText, totalLines);
    if (!parsed) {
      toast(`请输入 1–${totalLines} 之间的行号（如 120 或 120-140）`, true);
      return;
    }
    setSelection(parsed);
    selectionAnchorRef.current = parsed.startLine;
    setGotoOpen(false);
    scrollToLine(parsed.startLine, true);
  }, [gotoText, scrollToLine, toast, totalLines]);

  const gutterWidthPx = useMemo(() => computeGutterWidthPx(totalLines), [totalLines]);

  const vWin = useMemo(
    () =>
      computeVirtualCodeWindow({
        totalLines,
        scrollTop: Math.max(0, scrollTop - TOP_PAD_PX),
        viewportHeight,
        lineHeight,
        overscan: DEFAULT_VIRTUAL_OVERSCAN_LINES,
      }),
    [lineHeight, scrollTop, totalLines, viewportHeight],
  );

  // Lazy visible-window syntax highlighting for huge files (>300 KB / >5,000 lines)
  // that bypassed full-file tokenization via `shouldUseRichCodeLines === false`.
  const hasFullTokens = Boolean(tokenizedLines && tokenizedLines.length === totalLines && totalLines > 0);
  const windowTokensByLine = useMemo(() => {
    if (hasFullTokens || codeLang === "plain" || softWrap || vWin.endIdx <= vWin.startIdx) {
      return null;
    }
    const map = new Map<number, SyntaxToken[]>();
    const sliceLines: string[] = [];
    const sliceIndices: number[] = [];
    for (let i = vWin.startIdx; i < vWin.endIdx; i += 1) {
      const txt = normalizedLines[i] ?? "";
      if (shouldHighlightLineLength(txt)) {
        sliceLines.push(txt);
        sliceIndices.push(i);
      }
    }
    if (sliceLines.length > 0) {
      const lexed = tokenizeCodeLines(sliceLines, codeLang);
      for (let j = 0; j < sliceIndices.length; j += 1) {
        map.set(sliceIndices[j]!, lexed[j]!);
      }
    }
    return map;
  }, [codeLang, hasFullTokens, normalizedLines, softWrap, vWin.endIdx, vWin.startIdx]);

  // Memoized syntax tokens for soft-wrap mode (zero per-render re-tokenization on wrap scroll/selection)
  const wrapLineTokenCache = useMemo(
    () => new Map<number, SyntaxToken[] | undefined>(),
    [codeLang, normalizedLines],
  );
  const wrapTokensByLine = useMemo(() => {
    if (!softWrap || hasFullTokens || codeLang === "plain" || totalLines === 0 || totalLines > 5_000) {
      return null;
    }
    const map = new Map<number, SyntaxToken[]>();
    const sliceLines: string[] = [];
    const sliceIndices: number[] = [];
    for (let i = 0; i < totalLines; i += 1) {
      const txt = normalizedLines[i] ?? "";
      if (shouldHighlightLineLength(txt)) {
        sliceLines.push(txt);
        sliceIndices.push(i);
      }
    }
    if (sliceLines.length > 0) {
      const lexed = tokenizeCodeLines(sliceLines, codeLang);
      for (let j = 0; j < sliceIndices.length; j += 1) {
        map.set(sliceIndices[j]!, lexed[j]!);
      }
    }
    return map;
  }, [codeLang, hasFullTokens, normalizedLines, softWrap, totalLines]);

  const getWrappedLineTokens = useCallback(
    (idx: number, lineText: string): readonly SyntaxToken[] | undefined => {
      if (hasFullTokens) return tokenizedLines![idx];
      if (codeLang === "plain" || !shouldHighlightLineLength(lineText)) return undefined;
      if (wrapTokensByLine) return wrapTokensByLine.get(idx);
      if (wrapLineTokenCache.has(idx)) return wrapLineTokenCache.get(idx);
      const lexed = tokenizeCodeLines([lineText], codeLang)[0];
      wrapLineTokenCache.set(idx, lexed);
      return lexed;
    },
    [codeLang, hasFullTokens, tokenizedLines, wrapLineTokenCache, wrapTokensByLine],
  );

  const minimapMarkers = useMemo(
    () =>
      computeMinimapMarkers({
        totalLines,
        matches: searchResult.matches,
        activeMatchIndex: activeMatchIdx,
        highlightRange: externalHighlight,
        selectionRange: selection,
      }),
    [activeMatchIdx, externalHighlight, searchResult.matches, selection, totalLines],
  );

  const handleMinimapClick = useCallback(
    (ev: ReactMouseEvent<HTMLDivElement>) => {
      if (totalLines === 0) return;
      const rect = ev.currentTarget.getBoundingClientRect();
      if (rect.height <= 0) return;
      const ratio = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
      const targetLine = Math.max(1, Math.min(totalLines, Math.round(ratio * (totalLines - 1)) + 1));
      scrollToLine(targetLine, false);
    },
    [scrollToLine, totalLines],
  );

  const renderLineState = useCallback(
    (ln: number) => {
      const isHl =
        externalHighlight !== null &&
        ln >= externalHighlight.startLine &&
        ln <= externalHighlight.endLine;
      const isSel =
        selection !== null && ln >= selection.startLine && ln <= selection.endLine;
      const isPulse = jumpPulseLine === ln;
      return { isHl, isSel, isPulse };
    },
    [externalHighlight, jumpPulseLine, selection],
  );

  const sliceIndices = useMemo(() => {
    const arr: number[] = [];
    for (let i = vWin.startIdx; i < vWin.endIdx; i += 1) arr.push(i);
    return arr;
  }, [vWin.endIdx, vWin.startIdx]);

  // Bounded virtualized soft-wrap window so 50k+ line files never mount all rows simultaneously.
  const softWrapWin = useMemo(
    () =>
      softWrap
        ? computeSoftWrapVirtualWindow({
            totalLines,
            scrollTop,
            viewportHeight,
            estimatedLineHeight: lineHeight,
            anchorLine: jumpPulseLine,
          })
        : null,
    [jumpPulseLine, lineHeight, scrollTop, softWrap, totalLines, viewportHeight],
  );

  const wrapChunks = useMemo(() => {
    if (!softWrap || !softWrapWin) return [];
    const chunks: { start: number; end: number }[] = [];
    for (let s = softWrapWin.startIdx; s < softWrapWin.endIdx; s += WRAP_CHUNK_SIZE) {
      chunks.push({ start: s, end: Math.min(softWrapWin.endIdx, s + WRAP_CHUNK_SIZE) });
    }
    return chunks;
  }, [softWrap, softWrapWin]);

  const modLabel = IS_MAC || platform === "macos" || platform === "h5-macos" ? "⌘" : "Ctrl+";
  const canvasHeight = vWin.totalHeight + TOP_PAD_PX + BOTTOM_PAD_PX;
  const showBackToTop = softWrap ? wrapScrolledPastTop : scrollTop > viewportHeight * 0.75;

  return (
    <div
      ref={shellRef}
      className="cv-shell"
      data-lang={codeLang}
      data-virtualized={softWrap ? "wrap" : "fixed"}
      data-total-lines={totalLines}
      tabIndex={-1}
      onKeyDown={handleShellKeyDown}
      onCopy={handleShellCopy}
      onMouseDown={() => {
        if (logicalAllSelected) setLogicalAllSelected(false);
      }}
    >
      {/* Hidden 1-line height probe for exact --ts row alignment */}
      <div ref={probeRef} className="cv-line-probe" aria-hidden="true">
        Mg0
      </div>

      {/* In-file Find overlay bar (Mod+F) */}
      {findOpen ? (
        <div className="cv-overlay-bar" role="search" aria-label="文件内查找">
          <div className={`cv-overlay-input-wrap${searchResult.invalidRegex ? " is-error" : ""}`}>
            <Search size={13} aria-hidden="true" />
            <input
              ref={findInputRef}
              type="text"
              className="cv-overlay-input"
              value={findQuery}
              placeholder="文件内查找…"
              aria-label="查找文本"
              {...findIme.compositionProps}
              onBlur={findIme.onBlur}
              onChange={(ev) => setFindQuery(ev.target.value)}
              onKeyDown={(ev) => {
                if (findIme.isBlocked(ev)) return;
                if (ev.key === "Enter") {
                  ev.preventDefault();
                  stepMatch(ev.shiftKey ? -1 : 1);
                } else if (ev.key === "Escape") {
                  ev.preventDefault();
                  ev.stopPropagation();
                  closeFindBar();
                }
              }}
            />
          </div>
          <span
            className={`cv-overlay-count${findQuery && searchResult.matches.length === 0 ? " is-empty" : ""}`}
            title={searchResult.invalidRegex ?? undefined}
          >
            {searchResult.invalidRegex
              ? "正则无效"
              : !findQuery
                ? ""
                : searchResult.matches.length === 0
                  ? "0 / 0"
                  : `${activeMatchIdx + 1} / ${searchResult.matches.length}${searchResult.truncated ? "+" : ""}`}
          </span>
          <button
            type="button"
            className={`cv-chip-btn${findCase ? " is-active" : ""}`}
            title="区分大小写"
            aria-label="区分大小写"
            aria-pressed={findCase}
            onClick={() => setFindCase((v) => !v)}
          >
            Aa
          </button>
          <button
            type="button"
            className={`cv-chip-btn${findRegex ? " is-active" : ""}`}
            title="使用正则表达式"
            aria-label="使用正则表达式"
            aria-pressed={findRegex}
            onClick={() => setFindRegex((v) => !v)}
          >
            .*
          </button>
          <button
            type="button"
            className="cv-chip-btn"
            title="上一个匹配 (⇧Enter)"
            aria-label="上一个匹配"
            disabled={searchResult.matches.length === 0}
            onClick={() => stepMatch(-1)}
          >
            <ChevronUp size={14} />
          </button>
          <button
            type="button"
            className="cv-chip-btn"
            title="下一个匹配 (Enter)"
            aria-label="下一个匹配"
            disabled={searchResult.matches.length === 0}
            onClick={() => stepMatch(1)}
          >
            <ChevronDown size={14} />
          </button>
          <button
            type="button"
            className="cv-chip-btn"
            title="关闭查找 (Esc)"
            aria-label="关闭查找"
            onClick={closeFindBar}
          >
            <X size={13} />
          </button>
        </div>
      ) : null}

      {/* Go-to-Line overlay bar (Ctrl+G) */}
      {gotoOpen ? (
        <div className="cv-overlay-bar" role="dialog" aria-label="跳转到指定行">
          <div className="cv-overlay-input-wrap">
            <Hash size={13} aria-hidden="true" />
            <input
              ref={gotoInputRef}
              type="text"
              className="cv-overlay-input"
              value={gotoText}
              placeholder={`跳至行号 1–${totalLines}（如 120 或 120-140）`}
              aria-label="目标行号"
              {...gotoIme.compositionProps}
              onBlur={gotoIme.onBlur}
              onChange={(ev) => setGotoText(ev.target.value)}
              onKeyDown={(ev) => {
                if (gotoIme.isBlocked(ev)) return;
                if (ev.key === "Enter") {
                  ev.preventDefault();
                  submitGoto();
                } else if (ev.key === "Escape") {
                  ev.preventDefault();
                  setGotoOpen(false);
                  shellRef.current?.focus();
                }
              }}
            />
          </div>
          <button type="button" className="cv-chip-btn is-active" onClick={submitGoto}>
            跳转
          </button>
          <button
            type="button"
            className="cv-chip-btn"
            aria-label="关闭跳行"
            onClick={() => {
              setGotoOpen(false);
              shellRef.current?.focus();
            }}
          >
            <X size={13} />
          </button>
        </div>
      ) : null}

      {/* Main scroll viewport + optional right-edge minimap */}
      <div className="cv-stage">
        <div
          ref={scrollerRef}
          className={`cv-scroller${softWrap ? " is-wrap" : ""}`}
          onScroll={handleScroll}
        >
          {softWrap ? (
            <div className="cv-wrap-list">
              {softWrapWin && softWrapWin.topSpacerPx > 0 ? (
                <div aria-hidden="true" style={{ height: softWrapWin.topSpacerPx }} />
              ) : null}
              {wrapChunks.map((chunk) => (
                <div
                  key={chunk.start}
                  className="cv-wrap-chunk"
                  style={{
                    contentVisibility: "auto",
                    containIntrinsicSize: `auto ${(chunk.end - chunk.start) * lineHeight}px`,
                  }}
                >
                  {Array.from({ length: chunk.end - chunk.start }, (_, offset) => {
                    const idx = chunk.start + offset;
                    const ln = idx + 1;
                    const lineText = normalizedLines[idx] ?? "";
                    const { isHl, isSel, isPulse } = renderLineState(ln);
                    const toks = getWrappedLineTokens(idx, lineText);
                    const lineMatches = searchResult.byLine.get(idx);
                    return (
                      <div
                        key={ln}
                        data-cv-line={ln}
                        className={`cv-wrap-row${isHl ? " is-hl" : ""}${isSel ? " is-sel" : ""}${isPulse ? " is-jump-pulse" : ""}`}
                      >
                        <button
                          type="button"
                          className="cv-wrap-num"
                          style={{ width: gutterWidthPx }}
                          title="点击选中该行，Shift+点击选中行范围"
                          onClick={(ev) => handleLineNumberClick(ln, ev)}
                        >
                          {ln}
                        </button>
                        <div
                          className="cv-wrap-src"
                          onDoubleClick={
                            onDoubleClickLine
                              ? (ev) => {
                                  const col = resolveDoubleClickColumnInRow(ev, lineText.length);
                                  onDoubleClickLine({
                                    lineNumber: ln,
                                    column: col,
                                    scrollTop: Math.max(0, scrollerRef.current?.scrollTop ?? 0),
                                  });
                                }
                              : undefined
                          }
                        >
                          {renderFoldedCodeRow(lineText, toks, lineMatches, activeMatch)}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ))}
              {softWrapWin && softWrapWin.bottomSpacerPx > 0 ? (
                <div aria-hidden="true" style={{ height: softWrapWin.bottomSpacerPx }} />
              ) : null}
            </div>
          ) : (
            <div className="cv-canvas" style={{ height: canvasHeight }}>
              <div
                className="cv-window"
                style={{ transform: `translate3d(0, ${vWin.offsetTop + TOP_PAD_PX}px, 0)` }}
              >
                {/* Single sticky gutter column (1 CoreAnimation layer total) */}
                <div
                  className="cv-gutter-col"
                  style={{ width: gutterWidthPx }}
                  aria-hidden="false"
                >
                  {sliceIndices.map((idx) => {
                    const ln = idx + 1;
                    const { isHl, isSel } = renderLineState(ln);
                    const hasHit = searchResult.byLine.has(idx);
                    return (
                      <button
                        key={ln}
                        type="button"
                        className={`cv-gnum${isHl ? " is-hl" : ""}${isSel ? " is-sel" : ""}${hasHit ? " is-match-line" : ""}`}
                        style={{ height: lineHeight }}
                        title="点击选中该行，Shift+点击选中行范围"
                        onClick={(ev) => handleLineNumberClick(ln, ev)}
                      >
                        {ln}
                      </button>
                    );
                  })}
                </div>

                {/* Virtualized syntax-highlighted code lines */}
                <div className="cv-code-col">
                  {sliceIndices.map((idx) => {
                    const ln = idx + 1;
                    const lineText = normalizedLines[idx] ?? "";
                    const { isHl, isSel, isPulse } = renderLineState(ln);
                    const toks = hasFullTokens
                      ? tokenizedLines![idx]
                      : windowTokensByLine?.get(idx);
                    const lineMatches = searchResult.byLine.get(idx);
                    return (
                      <div
                        key={ln}
                        data-cv-line={ln}
                        className={`cv-row${isHl ? " is-hl" : ""}${isSel ? " is-sel" : ""}${isPulse ? " is-jump-pulse" : ""}`}
                        style={{ height: lineHeight, lineHeight: `${lineHeight}px` }}
                        onDoubleClick={
                          onDoubleClickLine
                            ? (ev) => {
                                const col = resolveDoubleClickColumnInRow(ev, lineText.length);
                                onDoubleClickLine({
                                  lineNumber: ln,
                                  column: col,
                                  scrollTop: Math.max(0, scrollerRef.current?.scrollTop ?? 0),
                                });
                              }
                            : undefined
                        }
                      >
                        {renderFoldedCodeRow(lineText, toks, lineMatches, activeMatch)}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Right-edge match / highlight minimap strip */}
        {minimapMarkers.length > 0 ? (
          <div className="cv-minimap" title="点击快速跳转至高亮或匹配位置" onClick={handleMinimapClick}>
            {minimapMarkers.map((m, i) => (
              <span key={`${m.kind}-${m.line}-${i}`} className={`cv-minimap-mark is-${m.kind}`} style={{ top: `${m.topPct}%`, height: `${m.heightPct}%` }} />
            ))}
          </div>
        ) : null}
        <FileLineQuoteAction
          filePath={filePath}
          lines={normalizedLines}
          lineSelection={selection}
          containerRef={scrollerRef}
          onQuoteToChat={onQuoteToChat}
          onClearLineSelection={() => { setSelection(null); selectionAnchorRef.current = null; }}
        />
      </div>

      {/* Calm reading status & quick-control footer */}
      <div className="cv-footer">
        <div className="cv-footer-group">
          <span className="cv-lang-badge">{LANG_DISPLAY[codeLang]}</span>
          {readOnlyReason ? (
            <span
              className="cv-readonly-badge truncate"
              data-testid="cv-readonly-badge"
              title={`只读：${readOnlyReason}`}
            >
              <Lock size={10.5} aria-hidden="true" />
              <span className="truncate">只读 · {readOnlyReason}</span>
            </span>
          ) : null}
          <button
            type="button"
            className="cv-footer-btn mono"
            title="点击跳转到指定行 (Ctrl+G)"
            onClick={openGotoBar}
          >
            {totalLines > 0
              ? softWrap
                ? `共 ${totalLines.toLocaleString()} 行`
                : `行 ${vWin.visibleStartLine}–${vWin.visibleEndLine} / 共 ${totalLines.toLocaleString()} 行`
              : "空文件"}
          </button>
          {selection ? (
            <>
              <span className="cv-footer-sel">
                已选 L{selection.startLine}
                {selection.endLine > selection.startLine ? `–L${selection.endLine}` : ""}
              </span>
              <button
                type="button"
                className="cv-footer-btn"
                title="复制所选行代码"
                onClick={() => void handleCopySelectionText()}
              >
                <Copy size={11} />
                <span>复制代码</span>
              </button>
              <button
                type="button"
                className="cv-footer-btn"
                title="复制 文件路径:行号 引用"
                onClick={() => void handleCopySelectionRef()}
              >
                <Hash size={11} />
                <span>复制引用</span>
              </button>
            </>
          ) : null}
        </div>
        <div className="cv-footer-group">
          <button
            type="button"
            className={`cv-footer-btn${findOpen ? " is-active" : ""}`}
            title={`文件内查找 (${modLabel}F)`}
            onClick={() => (findOpen ? closeFindBar() : openFindBar())}
          >
            <Search size={12} />
            <span>查找</span>
          </button>
          <button
            type="button"
            className={`cv-footer-btn${softWrap ? " is-active" : ""}`}
            title="切换软换行显示"
            aria-pressed={softWrap}
            onClick={() => {
              if (softWrap && scrollerRef.current) {
                setScrollTop(Math.max(0, scrollerRef.current.scrollTop));
              } else if (!softWrap) {
                setWrapScrolledPastTop(scrollTop > viewportHeight * 0.75);
              }
              setSoftWrap((v) => !v);
            }}
          >
            <WrapText size={12} />
            <span>自动换行</span>
          </button>
          {showBackToTop ? (
            <button
              type="button"
              className="cv-footer-btn"
              title="返回文件顶部"
              onClick={() => scrollToLine(1, false)}
            >
              <ArrowUp size={12} />
              <span>顶部</span>
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
});
