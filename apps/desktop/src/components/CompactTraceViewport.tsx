import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  AlertCircle,
  AppWindow,
  ArrowDown,
  ArrowUpDown,
  BookOpen,
  Bot,
  Brain,
  CalendarCheck,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileEdit,
  FileText,
  Globe,
  Info,
  Keyboard,
  MessageCircle,
  MousePointerClick,
  ScanEye,
  Search,
  SquareX,
  Terminal,
  Timer,
  Wifi,
  Wrench,
} from "lucide-react";
import { buildMinimalSettledSummary, classifyMinimalTraceAction } from "@herdr-pocket/protocol";
import { extractInlineEditDiff, prettyMaybeJson, toolInputFilePath, type ToolStep, type TurnEntry } from "../lib/chatFold";
import {
  buildDeepSeekFooterPhase,
  buildDeepSeekHeaderSummary,
  classifyTraceEntry,
  COMPACT_TRACE_ELAPSED_TICK_MS,
  COMPACT_TRACE_STYLE_OPTIONS,
  COMPACT_TRACE_VIEWPORT_MAX_HEIGHT_PX,
  extractT3FileDiffPills,
  formatCompactDuration,
  setCompactTraceStyle,
  shouldAutoFollowTraceScroll,
  shouldTickTraceElapsed,
  useCompactTraceStyle,
  type ActivityGroupRow,
  type TraceActionIconKind,
} from "../lib/compactTraceMode";
import { resolveNextCompactTraceOpen, resolveNextSingleThinkingDetailOpen } from "../lib/activityGroupOpenState";
import { resolveCompactStreamPresentation } from "../lib/assistantExecProgress";
import { looksLikeClickableFilePath } from "../lib/openFileTarget";
import { normalizeReasoningText } from "../lib/smoothStream";

const compactTraceCssReady: Promise<unknown> | null =
  typeof document !== "undefined" ? import("../styles/compact-trace.css").catch(() => {}) : null;

const TRACE_IO_PREVIEW_LIMIT = 3600;
/** Cap raw JSON payload string length before pretty-printing on click to prevent 80-100ms main-thread jank. */
const TRACE_RAW_JSON_FORMAT_MAX_CHARS = TRACE_IO_PREVIEW_LIMIT * 2;

/**
 * Single-layer trace label: renders concrete solid foreground glyphs ONCE (never
 * duplicated via `::before { content: attr(data-text) }`, never shifted by opposing
 * transforms, never `background-clip: text`, and never painting an underline bar
 * across streaming thinking pills). Preserves the zero-height aria-hidden shimmer
 * container for pause/reduced-motion guardrails without remounting per token.
 */
export const TraceShimmerText = memo(function TraceShimmerText({
  active,
  className = "",
  title,
  children,
}: {
  active: boolean;
  className?: string;
  title?: string;
  children: string;
}) {
  if (!active || !children) {
    return (
      <span className={className || undefined} title={title}>
        {children}
      </span>
    );
  }
  return (
    <span
      className={`ctv-shimmer-root is-shimmer${className ? ` ${className}` : ""}`}
      title={title}
      data-shimmer="true"
    >
      <span className="ctv-shimmer-base">{children}</span>
      <span className="ctv-shimmer-decor" aria-hidden="true">
        <span className="ctv-shimmer-sweep" aria-hidden="true">
          <span className="ctv-shimmer-hi" aria-hidden="true" />
        </span>
      </span>
    </span>
  );
});

function TraceActionIcon({ kind, size = 13 }: { kind: TraceActionIconKind; size?: number }) {
  switch (kind) {
    case "shell":
      return <Terminal size={size} />;
    case "thinking":
      return <Brain size={size} />;
    case "read":
      return <FileText size={size} />;
    case "edit":
      return <FileEdit size={size} />;
    case "search":
      return <Search size={size} />;
    case "cancel":
      return <SquareX size={size} />;
    case "web":
      return <Globe size={size} />;
    case "screenshot":
      return <Camera size={size} />;
    case "click":
      return <MousePointerClick size={size} />;
    case "wait":
      return <Timer size={size} />;
    case "input":
      return <Keyboard size={size} />;
    case "scroll":
      return <ArrowUpDown size={size} />;
    case "inspect":
      return <ScanEye size={size} />;
    case "tabs":
      return <AppWindow size={size} />;
    case "network":
      return <Wifi size={size} />;
    case "memory":
      return <BookOpen size={size} />;
    case "schedule":
      return <CalendarCheck size={size} />;
    case "social":
      return <MessageCircle size={size} />;
    case "subagent":
      return <Bot size={size} />;
    case "note":
      return <Info size={size} />;
    default:
      return <Wrench size={size} />;
  }
}

function truncateTraceIo(raw: string): string {
  if (raw.length <= TRACE_IO_PREVIEW_LIMIT) return raw;
  return `${raw.slice(0, TRACE_IO_PREVIEW_LIMIT)}\n…（已省略其余 ${raw.length - TRACE_IO_PREVIEW_LIMIT} 字符）`;
}

/**
 * Zero-background-CPU live elapsed seconds tracker for active execution traces.
 * Automatically stops ticking when done, hidden, or window-blurred.
 */
function useTraceClock(row: ActivityGroupRow, groupActive: boolean, isVisible: boolean, turnStartedAt?: number | null) {
  // Keep wall time, never the previous turn's duration, in component state.
  const [nowMs, setNowMs] = useState(Date.now);
  useEffect(() => {
    if (!groupActive || typeof window === "undefined" || typeof document === "undefined") {
      return;
    }

    let timer: ReturnType<typeof setInterval> | null = null;
    const syncTimer = () => {
      const canTick = shouldTickTraceElapsed({
        groupActive,
        isVisible,
        documentHidden: Boolean(document.hidden),
        windowFocused: typeof document.hasFocus === "function" ? document.hasFocus() : true,
      });
      if (canTick) {
        setNowMs(Date.now());
        if (!timer) timer = setInterval(() => setNowMs(Date.now()), COMPACT_TRACE_ELAPSED_TICK_MS);
      } else if (timer) {
        clearInterval(timer);
        timer = null;
      }
    };

    syncTimer();
    document.addEventListener("visibilitychange", syncTimer);
    window.addEventListener("focus", syncTimer);
    window.addEventListener("blur", syncTimer);
    return () => {
      if (timer) clearInterval(timer);
      document.removeEventListener("visibilitychange", syncTimer);
      window.removeEventListener("focus", syncTimer);
      window.removeEventListener("blur", syncTimer);
    };
  }, [groupActive, isVisible, turnStartedAt]);

  // A final packet can still carry the draft timestamp. Freeze the last live tick
  // for this row and prompt only; never advance historical rows with wall time.
  const ts = turnStartedAt ?? (row.ts > 0 ? row.ts : row.endTs);
  const live = useRef<{ id: string; ts: number; end: number } | null>(null);
  useEffect(() => {
    if (groupActive) live.current = { id: row.id, ts, end: nowMs };
  }, [groupActive, nowMs, row.id, ts]);
  const last = live.current;
  const endTs = !groupActive && last?.id === row.id && last.ts === ts ? Math.max(row.endTs, last.end) : row.endTs;
  const timed = useMemo(() => row.ts === ts && row.endTs === endTs ? row : { ...row, ts, endTs }, [row, ts, endTs]);
  const seconds = groupActive ? Math.max(1, Math.floor((nowMs - ts) / 1000)) : Math.round((endTs - ts) / 1000);
  return [timed, ts > 0 ? Math.max(0, seconds) : Number(groupActive)] as const;
}

/**
 * Full segmented Settings control for Execution Trace Style (`精简流` / `极简` / `完整`).
 */
export const CompactTraceStyleControl = memo(function CompactTraceStyleControl({
  className = "segmented",
}: {
  className?: string;
}) {
  const mode = useCompactTraceStyle();
  return (
    <div className={className} role="radiogroup" aria-label="精简执行流模式" data-testid="settings-compact-trace-control">
      {COMPACT_TRACE_STYLE_OPTIONS.map((opt) => {
        const active = mode === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={active}
            title={opt.note}
            className={active ? (className === "wf-seg" ? "on" : "active") : ""}
            onClick={() => setCompactTraceStyle(opt.value)}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
});

function formatTraceIoFast(raw: unknown): string {
  if (raw === undefined || raw === null || raw === "") return "";
  if (typeof raw === "string" && raw.length > TRACE_RAW_JSON_FORMAT_MAX_CHARS) {
    return truncateTraceIo(raw);
  }
  return truncateTraceIo(prettyMaybeJson(raw));
}

function InlineToolDetail({
  step,
  onOpenFile,
}: {
  step: ToolStep;
  onOpenFile?: (target: string) => void;
}) {
  const filePath = useMemo(() => {
    const p = toolInputFilePath(step.input);
    if (!p) return null;
    if (looksLikeClickableFilePath(p) || /^(?:\/|~\/|[A-Za-z]:[\\/])/.test(p)) return p;
    return null;
  }, [step.input]);
  const diffLines = useMemo(() => extractInlineEditDiff(step), [step]);
  const formattedInput = useMemo(() => formatTraceIoFast(step.input), [step.input]);
  const formattedOutput = useMemo(() => (step.result ? formatTraceIoFast(step.result.output) : ""), [step.result]);
  // Avoid repeating identical strings across IN and OUT when host/relay detail mirrors output
  const showInput = Boolean(formattedInput && formattedInput !== formattedOutput);
  const showOutput = Boolean(formattedOutput);

  return (
    <div className="ctv-ds-detail is-tool" data-testid="compact-trace-expanded-detail">
      {filePath && onOpenFile ? (
        <div className="ctv-ds-detail-head">
          <button
            type="button"
            className="ctv-ds-open-file-btn"
            onClick={() => onOpenFile(filePath)}
          >
            打开文件 · {filePath.split(/[\\/]/).pop() || filePath}
          </button>
        </div>
      ) : null}
      {diffLines.length > 0 ? (
        <div className="chat-edit-diff mono">
          {diffLines.slice(0, 60).map((dl, idx) => (
            <div key={idx} className={`chat-edit-diff-line ${dl.kind}`}>
              <span>{dl.kind === "del" ? "-" : "+"}</span>
              <span>{dl.text}</span>
            </div>
          ))}
        </div>
      ) : null}
      {showInput || showOutput || step.running ? (
        <div className="ctv-ds-io-card">
          {showInput ? (
            <div className="ctv-ds-io-section">
              <span className="ctv-ds-io-label">IN</span>
              <pre className="ctv-ds-io-text">{formattedInput}</pre>
            </div>
          ) : null}
          {showInput && (showOutput || step.running) ? <div className="ctv-ds-io-divider" /> : null}
          {showOutput ? (
            <div className="ctv-ds-io-section">
              <span className="ctv-ds-io-label">OUT</span>
              <pre className={`ctv-ds-io-text${step.isError ? " is-error" : ""}`}>
                {formattedOutput}
              </pre>
            </div>
          ) : step.running ? (
            <div className="ctv-ds-io-section">
              <span className="ctv-ds-io-label">OUT</span>
              <span className="ctv-ds-io-text is-running">正在执行…</span>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function InlineEntryDetail({
  entry,
  onOpenFile,
  renderThinkingBody,
}: {
  entry: TurnEntry;
  onOpenFile?: (target: string) => void;
  renderThinkingBody?: (text: string, streaming: boolean) => ReactNode;
}) {
  if (entry.kind === "thinking") {
    const normalizedText = normalizeReasoningText(entry.text);
    return (
      <div className="ctv-ds-detail is-thinking" data-testid="compact-trace-expanded-detail">
        {renderThinkingBody ? (
          renderThinkingBody(entry.text, Boolean(entry.streaming))
        ) : (
          <div className="ctv-ds-thinking-body">{normalizedText}</div>
        )}
      </div>
    );
  }
  if (entry.kind === "note") {
    return (
      <div className="ctv-ds-detail" data-testid="compact-trace-expanded-detail">
        <div style={{ whiteSpace: "pre-wrap" }}>{entry.text || entry.summary}</div>
      </div>
    );
  }
  return <InlineToolDetail step={entry.step} onOpenFile={onOpenFile} />;
}

export interface CompactTraceViewportProps {
  mode: "deepseek" | "t3";
  row: ActivityGroupRow;
  groupActive: boolean;
  /** True while the enclosing turn is still actively working on this unsettled group. */
  turnWorking?: boolean;
  turnStartedAt?: number | null;
  isVisible?: boolean;
  onOpenFile?: (target: string) => void;
  renderThinkingBody?: (text: string, streaming: boolean) => ReactNode;
  renderExtras?: ReactNode;
  /** Optional compatibility class appended to the stream header button. */
  headerBtnClassName?: string;
  /** Optional compatibility class appended to the scrollable trace viewport. */
  viewportClassName?: string;
}

/**
 * Multi-Mode Execution Trace Viewport (opt-in via Settings; default view stays classic detailed):
 * - compact stream mode: collapsible header + fixed-height (`max-height: 276px`)
 *   auto-following scrollable trace stream with soft fade masks + live bottom phase status footer.
 * - grouped rail mode: minimal single-line grouped rail with active icon, step count, diff/file pills,
 *   and elapsed duration that expands into crisp stepped cards.
 */
export const CompactTraceViewport = memo(function CompactTraceViewport({
  mode, row: sourceRow, groupActive, turnStartedAt, turnWorking = false, isVisible = true,
  onOpenFile, renderThinkingBody, renderExtras, headerBtnClassName = "", viewportClassName = "",
}: CompactTraceViewportProps) {
  const [row, elapsedSec] = useTraceClock(sourceRow, groupActive, isVisible, turnStartedAt);
  const source = useMemo<TurnEntry[]>(() => {
    if (row.entries && row.entries.length > 0) return row.entries;
    const fallback: TurnEntry[] = [];
    row.thoughts.forEach((text, i) => {
      fallback.push({ kind: "thinking", id: `${row.id}-th-${i}`, text, ts: row.ts });
    });
    row.tools.forEach((step) => {
      fallback.push({ kind: "tool", id: step.id, step, ts: step.ts });
    });
    row.notes.forEach((note, i) => {
      fallback.push({ kind: "note", id: `${row.id}-nt-${i}`, summary: note.summary, text: note.text, ts: row.endTs });
    });
    return fallback;
  }, [row.endTs, row.entries, row.id, row.notes, row.thoughts, row.tools, row.ts]);

  // Settled historical rows may still carry orphaned wire flags. Clear them for
  // the collapsed summary, inline step and expanded I/O detail together.
  const entries = useMemo(() => groupActive ? source : source.map((entry) => {
    if (entry.kind === "thinking" && entry.streaming) return { ...entry, streaming: false };
    if (entry.kind === "tool" && entry.step.running) return { ...entry, step: { ...entry.step, running: false } };
    return entry;
  }), [source, groupActive]);
  const classified = useMemo(() => entries.map(classifyTraceEntry), [entries]);
  const entryById = useMemo(() => new Map(entries.map((e) => [e.id, e])), [entries]);

  // The fixed-height stream opens while active or awaiting a reply. Grouped steps honor defaultOpen.
  const [open, setOpen] = useState<boolean>(() =>
    mode === "deepseek"
      ? Boolean(groupActive || turnWorking || row.defaultOpen || !row.hasFollowingAssistant)
      : Boolean(row.defaultOpen),
  );
  const userToggledRef = useRef(false);

  useEffect(() => {
    setOpen((prev) => resolveNextCompactTraceOpen({
      mode, prevOpen: prev, userToggled: userToggledRef.current, groupActive, turnWorking,
      defaultOpen: Boolean(row.defaultOpen), hasFollowingAssistant: Boolean(row.hasFollowingAssistant),
    }));
  }, [groupActive, mode, row.defaultOpen, row.hasFollowingAssistant, turnWorking]);

  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());

  const [singleDetailOpen, setSingleDetailOpen] = useState<boolean>(() =>
    Boolean(!groupActive && !turnWorking && row.defaultOpen && !row.hasFollowingAssistant),
  );
  const singleUserToggledRef = useRef(false);

  useEffect(() => {
    setSingleDetailOpen((prev) => resolveNextSingleThinkingDetailOpen({
      prevOpen: prev, userToggled: singleUserToggledRef.current, groupActive, turnWorking,
      defaultOpen: Boolean(row.defaultOpen), hasFollowingAssistant: Boolean(row.hasFollowingAssistant),
    }));
  }, [groupActive, row.defaultOpen, row.hasFollowingAssistant, turnWorking]);

  // Smart auto-follow scroll + soft top/bottom fade masks for the fixed-height compact viewport.
  // Combines inline maxHeight (frame-0 clamp), dynamic CSS-ready settle, and ResizeObserver so
  // cold-open / slow CSS / resize ALWAYS snaps to bottom unless the user scrolled up or expanded a step.
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const userPausedRef = useRef(false);
  const programmaticScrollRef = useRef(false);
  const scrollRafRef = useRef<number | null>(null);
  const [pausedUp, setPausedUp] = useState(false);
  const [fadeMask, setFadeMask] = useState<"none" | "top" | "bottom" | "both">("none");

  const toggleEntry = useCallback((id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
        // Pause auto-follow when the user expands a step during streaming so incoming tokens
        // never yank the expanded detail out of view.
        userPausedRef.current = true;
        setPausedUp(true);
      }
      return next;
    });
  }, []);

  const syncScrollMasks = useCallback((fromUserScroll = false) => {
    const el = viewportRef.current;
    if (!el) return;
    const overflow = el.scrollHeight - el.clientHeight > 6;
    if (!overflow) {
      setFadeMask((prev) => (prev === "none" ? prev : "none"));
      userPausedRef.current = false;
      setPausedUp((prev) => (prev ? false : prev));
      return;
    }
    const atTop = el.scrollTop <= 4;
    const atBottom = shouldAutoFollowTraceScroll({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    });
    if (fromUserScroll && !programmaticScrollRef.current) {
      userPausedRef.current = !atBottom;
    } else if (atBottom && !userPausedRef.current) {
      userPausedRef.current = false;
    }
    const nextPaused = userPausedRef.current;
    setPausedUp((prev) => (prev === nextPaused ? prev : nextPaused));
    const nextFade = !atTop && !atBottom ? "both" : !atTop ? "top" : !atBottom ? "bottom" : "none";
    setFadeMask((prev) => (prev === nextFade ? prev : nextFade));
  }, []);

  const snapToBottomIfFollowing = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    if (!userPausedRef.current) {
      const target = Math.max(0, el.scrollHeight - el.clientHeight);
      if (Math.abs(el.scrollTop - target) > 1) {
        programmaticScrollRef.current = true;
        el.scrollTop = el.scrollHeight;
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => {
            programmaticScrollRef.current = false;
          });
        } else {
          programmaticScrollRef.current = false;
        }
      }
    }
    syncScrollMasks(false);
  }, [syncScrollMasks]);

  const scheduleSnapToBottom = useCallback(() => {
    if (typeof requestAnimationFrame !== "function") {
      snapToBottomIfFollowing();
      return;
    }
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      snapToBottomIfFollowing();
    });
  }, [snapToBottomIfFollowing]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, []);

  const handleViewportScroll = useCallback(() => {
    syncScrollMasks(true);
  }, [syncScrollMasks]);

  const dsHeader = useMemo(
    () => buildDeepSeekHeaderSummary(row, classified, groupActive),
    [classified, groupActive, row],
  );
  const dsFooter = useMemo(
    () => buildDeepSeekFooterPhase(row, groupActive, elapsedSec),
    [elapsedSec, groupActive, row],
  );
  const streamView = useMemo(
    () => resolveCompactStreamPresentation({ classified, header: dsHeader, open }),
    [classified, dsHeader, open],
  );
  const hasSuppressedPlanning = streamView.visibleEntries.length < classified.length;

  const isSinglePureThinkingEarly =
    row.tools.length === 0 &&
    classified.length === 1 &&
    classified[0]?.kind === "thinking";
  const traceViewportOpen = isSinglePureThinkingEarly ? singleDetailOpen : open;

  const lastEntryFingerprint = useMemo(() => {
    const last = streamView.visibleEntries[streamView.visibleEntries.length - 1];
    const lastRaw = last ? entryById.get(last.id) : undefined;
    const bodyLen = lastRaw?.kind === "thinking" ? lastRaw.text.length : 0;
    return `${streamView.visibleEntries.length}:${last?.id ?? ""}:${last?.summary.length ?? 0}:${bodyLen}`;
  }, [entryById, streamView.visibleEntries]);

  const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

  useIsomorphicLayoutEffect(() => {
    if (mode !== "deepseek" || !traceViewportOpen) return;
    snapToBottomIfFollowing();
    scheduleSnapToBottom();
  }, [lastEntryFingerprint, mode, scheduleSnapToBottom, snapToBottomIfFollowing, traceViewportOpen]);

  useEffect(() => {
    if (mode !== "deepseek" || !traceViewportOpen) return;
    let alive = true;
    const settleAfterCss = () => {
      if (!alive) return;
      scheduleSnapToBottom();
    };
    void compactTraceCssReady?.then(settleAfterCss);
    if (typeof document !== "undefined" && document.fonts?.ready) {
      void document.fonts.ready.then(settleAfterCss);
    }
    const vp = viewportRef.current;
    if (!vp || typeof ResizeObserver === "undefined") {
      return () => {
        alive = false;
      };
    }
    const ro = new ResizeObserver(() => {
      if (alive) scheduleSnapToBottom();
    });
    ro.observe(vp);
    return () => {
      alive = false;
      ro.disconnect();
    };
  }, [mode, scheduleSnapToBottom, traceViewportOpen]);

  const jumpToBottom = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    userPausedRef.current = false;
    setPausedUp(false);
    programmaticScrollRef.current = true;
    el.scrollTop = el.scrollHeight;
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        programmaticScrollRef.current = false;
      });
    } else {
      programmaticScrollRef.current = false;
    }
    syncScrollMasks(false);
  }, [syncScrollMasks]);

  const t3FilePills = useMemo(
    () => (mode === "t3" ? extractT3FileDiffPills(row.tools) : []),
    [mode, row.tools],
  );

  if (mode === "t3") {
    const activeAction = row.activeStep ? classifyTraceEntry({ kind: "tool", id: row.activeStep.id, step: row.activeStep, ts: row.activeStep.ts }) : null;
    const stepCount = Math.max(classified.length, row.tools.length + row.thoughts.length);
    const durLabel = elapsedSec >= 1 ? formatCompactDuration(elapsedSec) : "";
    const settledActions = row.tools.map((t) => classifyMinimalTraceAction(t.name, t.category));
    const lastToolEntry = [...classified].reverse().find((c) => c.kind === "tool");
    const lastT3Icon: TraceActionIconKind = activeAction?.iconKind ?? lastToolEntry?.iconKind ?? (row.thoughts.length > 0 ? "thinking" : "tool");
    const barTitle = groupActive
      ? activeAction ? (activeAction.summary ? `${activeAction.verb} · ${activeAction.summary}` : activeAction.verb) : dsHeader.leadText
      : row.tools.length > 0 ? buildMinimalSettledSummary(settledActions, { thoughtCount: row.thoughts.length, failedCount: row.failedCount }) : (row.headline || dsHeader.leadText);

    return (
      <div
        data-chat-pos={row.pos}
        data-testid="compact-trace-root"
        data-trace-style="t3"
        className={`ctv-root mode-t3${groupActive ? " is-live" : ""}${row.failedCount > 0 ? " is-error" : ""}`}
      >
        <div className="ctv-t3-bar-wrap">
          <button
            type="button"
            className={`ctv-t3-bar${groupActive ? " is-live" : ""}${row.failedCount > 0 ? " is-error" : ""}`}
            data-testid="compact-trace-t3-bar"
            aria-expanded={open}
            onClick={() => {
              userToggledRef.current = true;
              setOpen((v) => !v);
            }}
          >
            <span className="ctv-t3-ic" data-icon-kind={lastT3Icon} aria-hidden="true">
              {groupActive ? (
                activeAction ? <TraceActionIcon kind={activeAction.iconKind} size={13} /> : <Brain size={13} />
              ) : (
                <TraceActionIcon kind={lastT3Icon} size={13} />
              )}
            </span>
            <span className="ctv-t3-title" title={barTitle}>
              {barTitle}
            </span>
            <span className="ctv-t3-count mono num">{stepCount} 步</span>
            {t3FilePills.length > 0 ? (
              <span className="ctv-t3-pills">
                {t3FilePills.map((pill) => (
                  <span key={pill.fullPath} className="ctv-t3-file-pill mono" title={pill.fullPath}>
                    <span className="truncate">{pill.fileName}</span>
                    {pill.added > 0 ? <span className="ctv-t3-diff-add">+{pill.added}</span> : null}
                    {pill.removed > 0 ? <span className="ctv-t3-diff-del">-{pill.removed}</span> : null}
                  </span>
                ))}
              </span>
            ) : null}
            {durLabel ? <span className="ctv-t3-elapsed mono num">{durLabel}</span> : null}
            <ChevronRight size={13} className={`ctv-t3-chev${open ? " is-open" : ""}`} aria-hidden="true" />
          </button>
        </div>

        {renderExtras}

        {open ? (
          <div className="ctv-t3-cards" data-testid="compact-trace-t3-cards">
            {streamView.visibleEntries.map((item, idx) => {
              const isItemOpen = expandedIds.has(item.id);
              const rawEntry = entryById.get(item.id);
              const isLiveThinking =
                item.kind === "thinking" &&
                (item.running || (!hasSuppressedPlanning && groupActive && !row.activeStep && idx === streamView.visibleEntries.length - 1));
              const isNoteRow = item.kind === "note" && Boolean(item.summary);
              const displayVerb = isNoteRow
                ? item.summary
                : isLiveThinking
                  ? "思考中…"
                  : item.kind === "thinking"
                    ? "思考过程"
                    : item.verb;
              const displaySummary = isNoteRow
                ? ""
                : item.summary && item.summary.trim() !== displayVerb.trim()
                  ? item.summary
                  : "";
              return (
                <div
                  key={item.id}
                  className={`ctv-t3-step-card${item.kind === "thinking" ? " t3-inline-think-block" : ""}`}
                  data-thinking-streaming={isLiveThinking ? "true" : undefined}
                >
                  <button
                    type="button"
                    className="ctv-t3-step-head"
                    aria-expanded={isItemOpen}
                    onClick={() => toggleEntry(item.id)}
                  >
                    <span className="ctv-ds-ic" data-icon-kind={item.iconKind} aria-hidden="true">
                      <TraceActionIcon kind={item.iconKind} size={13} />
                    </span>
                    <span className="ctv-ds-verb">{displayVerb}</span>
                    {displaySummary ? (
                      <>
                        <span className="ctv-ds-sep" aria-hidden="true" />
                        <span className="ctv-ds-summary">{displaySummary}</span>
                      </>
                    ) : null}
                    {item.running || isLiveThinking ? <span className="ctv-ds-row-live-dot" aria-hidden="true" /> : null}
                    <ChevronRight size={12} className={`ctv-t3-chev${isItemOpen ? " is-open" : ""}`} aria-hidden="true" />
                  </button>
                  {isItemOpen && rawEntry ? (
                    <div className="ctv-t3-step-body">
                      <InlineEntryDetail
                        entry={rawEntry}
                        onOpenFile={onOpenFile}
                        renderThinkingBody={renderThinkingBody}
                      />
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}
      </div>
    );
  }

  // Default: compact execution stream (borderless airy rows + 276px scrollable trace viewport + calm footer)
  const fadeCls =
    fadeMask === "both"
      ? " has-fade-both"
      : fadeMask === "top"
        ? " has-fade-top"
        : fadeMask === "bottom"
          ? " has-fade-bottom"
          : "";
  const settledCollapsed = !groupActive && !open;
  const hasAnyTool = row.tools.length > 0 || classified.some((c) => c.kind === "tool");
  const isPureThinking = !hasAnyTool && classified.length > 0 && classified.every((c) => c.kind === "thinking");
  const hasOnlyNotes = !hasAnyTool && classified.length > 0 && classified.every((c) => c.kind === "note");
  const isSinglePureThinking = isPureThinking && classified.length === 1;
  const lastCalledTool = [...classified].reverse().find((c) => c.kind === "tool");
  const latestActivityIcon: TraceActionIconKind = row.activeStep
    ? classifyTraceEntry({ kind: "tool", id: row.activeStep.id, step: row.activeStep, ts: row.activeStep.ts }).iconKind
    : groupActive ? "thinking" : (lastCalledTool?.iconKind ?? streamView.visibleEntries[streamView.visibleEntries.length - 1]?.iconKind ?? "thinking");
  const minimalSettledLead = !groupActive && row.tools.length > 0 && !/^已执行\s+\d+\s+个步骤/.test(dsHeader.leadText)
    ? buildMinimalSettledSummary(row.tools.map((t) => classifyMinimalTraceAction(t.name, t.category)), { thoughtCount: row.thoughts.length, failedCount: row.failedCount })
    : dsHeader.leadText;

  // Single pure-thinking turn (live OR settled): render ONE breathable single-line disclosure row
  // (never 3 stacked Header + Viewport + Footer rows), expanding directly into the thought body on click.
  if (isSinglePureThinking) {
    const singleItem = classified[0]!;
    const singleRawEntry = entryById.get(singleItem.id);
    const singleSummary = singleItem.summary.trim();
    const singleHasBody = Boolean(singleRawEntry && singleRawEntry.kind === "thinking" && singleRawEntry.text.trim());
    const singleExpandable = Boolean(singleHasBody || singleSummary || groupActive);
    const hasMeasuredSpan = row.endTs > 0 && row.ts > 0 && row.endTs > row.ts;
    const isAsstSubSec = row.id.startsWith("asst-trace-") && row.endTs > 0 && row.ts > 0 && row.endTs === row.ts;
    const singleDurationLabel = groupActive
      ? formatCompactDuration(Math.max(1, elapsedSec))
      : elapsedSec >= 1
        ? `用时 ${formatCompactDuration(elapsedSec)}`
        : hasMeasuredSpan || isAsstSubSec
          ? "用时 <1 秒"
          : "";

    return (
      <div
        data-chat-pos={row.pos}
        data-testid="compact-trace-root"
        data-trace-style="deepseek"
        data-thinking-streaming={groupActive ? "true" : undefined}
        className={`ctv-root mode-deepseek is-pure-thinking is-single-thinking t3-inline-think-block${groupActive ? " is-live" : " is-settled"}${singleDetailOpen ? " is-open" : ""}`}
      >
        <div className={`ctv-ds-head-bar${!groupActive && !singleDetailOpen ? " is-turn-process" : ""}`}>
          <button
            type="button"
            className={`ctv-ds-head-btn is-thinking-head is-single-thinking-row${!groupActive ? " is-settled-trigger" : ""}${headerBtnClassName ? ` ${headerBtnClassName}` : ""}`}
            data-testid="compact-trace-deepseek-header"
            aria-expanded={singleExpandable ? singleDetailOpen : undefined}
            disabled={!singleExpandable}
            onClick={() => {
              if (!singleExpandable) return;
              singleUserToggledRef.current = true;
              userToggledRef.current = true;
              setSingleDetailOpen((v) => !v);
            }}
          >
            <span className="ctv-ds-head-ic is-thinking" aria-hidden="true"><Brain size={14} /></span>
            <TraceShimmerText active={groupActive} className="ctv-ds-head-lead is-thinking">{groupActive ? "思考中…" : "思考过程"}</TraceShimmerText>
            {singleSummary ? <TraceShimmerText active={groupActive} className="ctv-ds-head-snippet" title={singleSummary}>{singleSummary}</TraceShimmerText> : null}
            {singleDurationLabel ? (
              <span className={`ctv-ds-settled-meta is-duration${groupActive ? " is-live-meta" : ""}`} data-testid="compact-trace-deepseek-footer" data-phase={dsFooter.phaseKind}>
                {singleDurationLabel}
              </span>
            ) : null}
            {groupActive ? <span className="ctv-ds-row-live-dot" aria-hidden="true" /> : null}
            {singleExpandable ? <ChevronRight size={13} className={`ctv-ds-head-chev is-trailing${singleDetailOpen ? " is-open" : ""}`} aria-hidden="true" /> : null}
          </button>
        </div>
        {singleDetailOpen && singleExpandable ? (
          <div
            ref={viewportRef}
            className="ctv-ds-single-thought"
            data-testid="compact-trace-deepseek-viewport"
            style={{ maxHeight: `${COMPACT_TRACE_VIEWPORT_MAX_HEIGHT_PX}px`, overflowY: "auto" }}
            onScroll={handleViewportScroll}
          >
            {singleHasBody && singleRawEntry ? (
              <InlineEntryDetail entry={singleRawEntry} onOpenFile={onOpenFile} renderThinkingBody={renderThinkingBody} />
            ) : (
              <div className="ctv-ds-detail is-thinking" data-testid="compact-trace-expanded-detail">
                <div className="ctv-ds-thinking-body">{singleSummary || "正在持续推理中…"}</div>
              </div>
            )}
          </div>
        ) : null}
        {renderExtras}
      </div>
    );
  }

  return (
    <div
      data-chat-pos={row.pos}
      data-testid="compact-trace-root"
      data-trace-style="deepseek"
      className={`ctv-root mode-deepseek${groupActive ? " is-live" : " is-settled"}${isPureThinking ? " is-pure-thinking" : ""}${row.failedCount > 0 ? " is-error" : ""}${open ? " is-open" : ""}`}
    >
      <div className={`ctv-ds-head-bar${settledCollapsed ? " is-turn-process" : ""}`}>
        <button
          type="button"
          className={`ctv-ds-head-btn is-unified-head${settledCollapsed ? " is-settled-trigger" : ""}${groupActive ? " is-live-head" : ""}${isPureThinking ? " is-thinking-head" : ""}${headerBtnClassName ? ` ${headerBtnClassName}` : ""}`}
          data-testid="compact-trace-deepseek-header"
          aria-expanded={open}
          title={streamView.suppressedPlanningNote || undefined}
          onClick={() => {
            userToggledRef.current = true;
            setOpen((v) => !v);
          }}
        >
          <span className={`ctv-ds-head-ic${dsFooter.phaseKind === "error" ? " is-error" : ""}`} data-icon-kind={latestActivityIcon} aria-hidden="true">
            {settledCollapsed && hasOnlyNotes ? <Info size={13} /> : <TraceActionIcon kind={latestActivityIcon} size={13} />}
          </span>
          <TraceShimmerText active={groupActive} className={`ctv-ds-head-lead${isPureThinking ? " is-thinking" : ""}`}>
            {settledCollapsed ? minimalSettledLead : dsHeader.leadText}
          </TraceShimmerText>
          {!settledCollapsed && streamView.headerSnippet ? (
            <>
              <span className="ctv-ds-sep" aria-hidden="true" />
              <span className="ctv-ds-head-snippet" title={streamView.headerSnippet}>
                {streamView.headerSnippet}
              </span>
            </>
          ) : null}
          <span
            className={`ctv-ds-settled-meta is-trailing-meta${groupActive ? " is-live-meta" : ""}${dsFooter.phaseKind === "error" ? " is-has-warn" : ""}`}
            data-testid="compact-trace-deepseek-footer"
            data-phase={dsFooter.phaseKind}
          >
            {groupActive ? (
              <TraceShimmerText active={groupActive} className="ctv-ds-footer-text">
                {dsFooter.text}
              </TraceShimmerText>
            ) : (
              dsFooter.text
            )}
          </span>
          {groupActive ? <span className="ctv-ds-row-live-dot" aria-hidden="true" /> : null}
          {open ? (
            <ChevronDown size={13} className="ctv-ds-head-chev is-trailing is-open" aria-hidden="true" />
          ) : (
            <ChevronRight size={13} className="ctv-ds-head-chev is-trailing" aria-hidden="true" />
          )}
        </button>
      </div>

      {open ? (
        <div className="ctv-ds-stage">
          <div
            ref={viewportRef}
            className={`ctv-ds-viewport${fadeCls}${viewportClassName ? ` ${viewportClassName}` : ""}`}
            style={{ maxHeight: `${COMPACT_TRACE_VIEWPORT_MAX_HEIGHT_PX}px`, overflowY: "auto" }}
            data-testid="compact-trace-deepseek-viewport"
            data-autofollow-paused={pausedUp ? "true" : "false"}
            onScroll={handleViewportScroll}
          >
            {streamView.visibleEntries.map((item, idx) => {
              const isItemOpen = expandedIds.has(item.id);
              const rawEntry = entryById.get(item.id);
              const isLiveThinking =
                item.kind === "thinking" &&
                (item.running || (!hasSuppressedPlanning && groupActive && !row.activeStep && idx === streamView.visibleEntries.length - 1));
              const rowRunning = Boolean(item.running || isLiveThinking);
              const isNoteRow = item.kind === "note" && Boolean(item.summary);
              const displayVerb = isNoteRow
                ? item.summary
                : isLiveThinking
                  ? "思考中…"
                  : item.kind === "thinking"
                    ? "思考过程"
                    : item.verb;
              const displaySummary = isNoteRow
                ? ""
                : item.summary && item.summary.trim() !== displayVerb.trim()
                  ? item.summary
                  : "";
              return (
                <div
                  key={item.id}
                  className={`ctv-ds-item${item.kind === "thinking" ? " t3-inline-think-block" : ""}`}
                  data-testid="compact-trace-row"
                  data-trace-kind={item.kind}
                  data-thinking-streaming={isLiveThinking ? "true" : undefined}
                >
                  <button
                    type="button"
                    className={`ctv-ds-row${item.kind === "thinking" ? " is-thinking" : ""}${isNoteRow ? " is-note" : ""}${isItemOpen ? " is-open" : ""}${rowRunning ? " is-running" : ""}${item.isError ? " is-error" : ""}`}
                    aria-expanded={isItemOpen}
                    onClick={() => toggleEntry(item.id)}
                  >
                    <span className="ctv-ds-ic" data-icon-kind={item.iconKind} aria-hidden="true">
                      <TraceActionIcon kind={item.iconKind} size={13} />
                    </span>
                    <TraceShimmerText
                      active={rowRunning}
                      className="ctv-ds-verb"
                      title={isNoteRow ? displayVerb : undefined}
                    >
                      {displayVerb}
                    </TraceShimmerText>
                    {displaySummary ? (
                      <>
                        <span className="ctv-ds-sep" aria-hidden="true" />
                        <TraceShimmerText
                          active={rowRunning}
                          className="ctv-ds-summary"
                          title={`${displayVerb} · ${displaySummary}`}
                        >
                          {displaySummary}
                        </TraceShimmerText>
                      </>
                    ) : null}
                    {item.isError ? (
                      <span className="ctv-ds-err-pill" title="该步骤未成功">
                        异常
                      </span>
                    ) : null}
                    {rowRunning ? <span className="ctv-ds-row-live-dot" aria-hidden="true" /> : null}
                    <ChevronRight
                      size={12}
                      className={`ctv-ds-row-chev${isItemOpen ? " is-open" : ""}`}
                      aria-hidden="true"
                    />
                  </button>
                  {isItemOpen && rawEntry ? (
                    <InlineEntryDetail
                      entry={rawEntry}
                      onOpenFile={onOpenFile}
                      renderThinkingBody={renderThinkingBody}
                    />
                  ) : null}
                </div>
              );
            })}
          </div>
          {pausedUp && groupActive ? (
            <button
              type="button"
              className="ctv-ds-jump-bottom"
              data-testid="compact-trace-jump-bottom"
              onClick={jumpToBottom}
            >
              <ArrowDown size={11} aria-hidden="true" />
              <span>最新步骤</span>
            </button>
          ) : null}
        </div>
      ) : null}

      {renderExtras}
    </div>
  );
});
