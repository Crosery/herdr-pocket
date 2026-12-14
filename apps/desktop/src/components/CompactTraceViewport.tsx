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
  ArrowDown,
  Atom,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FileEdit,
  FileText,
  GitFork,
  Globe,
  Info,
  Search,
  SquareX,
  Terminal,
  Wrench,
} from "lucide-react";
import {
  extractInlineEditDiff,
  prettyMaybeJson,
  toolInputFilePath,
  type ToolStep,
  type TurnEntry,
} from "../lib/chatFold";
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
  type CompactTraceStyle,
  type TraceActionIconKind,
} from "../lib/compactTraceMode";
import { looksLikeClickableFilePath } from "../lib/openFileTarget";

const compactTraceCssReady: Promise<unknown> | null =
  typeof document !== "undefined" ? import("../styles/compact-trace.css").catch(() => {}) : null;

const TRACE_IO_PREVIEW_LIMIT = 3600;

function TraceActionIcon({ kind, size = 13 }: { kind: TraceActionIconKind; size?: number }) {
  switch (kind) {
    case "shell":
      return <Terminal size={size} />;
    case "thinking":
      return <Atom size={size} />;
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
function useTraceElapsedSeconds(row: ActivityGroupRow, groupActive: boolean, isVisible: boolean): number {
  const startMs = row.ts > 0 ? row.ts : row.endTs > 0 ? row.endTs : 0;
  const computeNowSec = useCallback(() => {
    if (!groupActive) {
      if (row.endTs > 0 && row.ts > 0 && row.endTs > row.ts) {
        return Math.round((row.endTs - row.ts) / 1000);
      }
      return 0;
    }
    if (startMs <= 0) return 1;
    return Math.max(1, Math.floor((Date.now() - startMs) / 1000));
  }, [groupActive, row.endTs, row.ts, startMs]);

  const [elapsedSec, setElapsedSec] = useState<number>(() => computeNowSec());

  useEffect(() => {
    setElapsedSec(computeNowSec());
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
        setElapsedSec(computeNowSec());
        if (!timer) {
          timer = setInterval(() => {
            setElapsedSec(computeNowSec());
          }, COMPACT_TRACE_ELAPSED_TICK_MS);
        }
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
  }, [computeNowSec, groupActive, isVisible]);

  return elapsedSec;
}

/**
 * Compact inline 3-mode trace switcher (`精简流` / `极简` / `完整`) placed cleanly inside trace headers.
 */
export const CompactTraceModeSwitcher = memo(function CompactTraceModeSwitcher({
  value,
  onChange,
}: {
  value?: CompactTraceStyle;
  onChange?: (mode: CompactTraceStyle) => void;
}) {
  const storeMode = useCompactTraceStyle();
  const activeMode = value ?? storeMode;
  const select = onChange ?? setCompactTraceStyle;

  return (
    <div
      className="ctv-mode-switch"
      role="radiogroup"
      aria-label="执行流展示模式"
      data-testid="compact-trace-mode-switcher"
      onClick={(e) => e.stopPropagation()}
    >
      {COMPACT_TRACE_STYLE_OPTIONS.map((opt) => {
        const active = activeMode === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={active}
            title={`${opt.label}：${opt.note}`}
            data-trace-mode={opt.value}
            className={`ctv-mode-btn${active ? " is-active" : ""}`}
            onClick={() => select(opt.value)}
          >
            {opt.shortLabel}
          </button>
        );
      })}
    </div>
  );
});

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
  const formattedInput = useMemo(() => prettyMaybeJson(step.input), [step.input]);
  const formattedOutput = useMemo(() => (step.result ? prettyMaybeJson(step.result.output) : ""), [step.result]);

  return (
    <div className="ctv-ds-detail" data-testid="compact-trace-expanded-detail">
      <div className="ctv-ds-detail-head">
        <span className="mono truncate">{step.name}</span>
        {filePath && onOpenFile ? (
          <button
            type="button"
            className="ctv-ds-open-file-btn"
            onClick={() => onOpenFile(filePath)}
          >
            打开文件
          </button>
        ) : null}
      </div>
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
      {formattedInput ? (
        <pre className="ctv-ds-detail-pre">{truncateTraceIo(formattedInput)}</pre>
      ) : null}
      {formattedOutput ? (
        <pre className={`ctv-ds-detail-pre${step.isError ? " is-error" : ""}`}>
          {truncateTraceIo(formattedOutput)}
        </pre>
      ) : step.running ? (
        <div className="ctv-ds-detail-head">正在执行…</div>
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
    return (
      <div className="ctv-ds-detail" data-testid="compact-trace-expanded-detail">
        {renderThinkingBody ? (
          renderThinkingBody(entry.text, Boolean(entry.streaming))
        ) : (
          <div style={{ whiteSpace: "pre-wrap" }}>{entry.text}</div>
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
  isVisible?: boolean;
  onModeChange?: (mode: CompactTraceStyle) => void;
  onOpenFile?: (target: string) => void;
  renderThinkingBody?: (text: string, streaming: boolean) => ReactNode;
  renderExtras?: ReactNode;
}

/**
 * Multi-Mode Execution Trace Viewport:
 * - `deepseek`: DeepSeek Harness style collapsible header + fixed-height (`max-height: 276px`)
 *   auto-following scrollable trace stream with soft fade masks + live bottom phase status footer.
 * - `t3`: T3 Code minimal single-line grouped rail with active icon, step count, diff/file pills,
 *   and elapsed duration that expands into crisp stepped cards.
 */
export const CompactTraceViewport = memo(function CompactTraceViewport({
  mode,
  row,
  groupActive,
  isVisible = true,
  onModeChange,
  onOpenFile,
  renderThinkingBody,
  renderExtras,
}: CompactTraceViewportProps) {
  const entries = useMemo<TurnEntry[]>(() => {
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

  const classified = useMemo(() => entries.map(classifyTraceEntry), [entries]);
  const entryById = useMemo(() => new Map(entries.map((e) => [e.id, e])), [entries]);

  // DeepSeek opens the compact fixed-height stream while active or awaiting final reply; T3 starts collapsed unless defaultOpen
  const [open, setOpen] = useState<boolean>(() =>
    mode === "deepseek"
      ? Boolean(groupActive || row.defaultOpen || !row.hasFollowingAssistant)
      : Boolean(row.defaultOpen),
  );
  const userToggledRef = useRef(false);

  useEffect(() => {
    if (userToggledRef.current) return;
    if (mode === "deepseek") {
      if (groupActive || row.defaultOpen) setOpen(true);
      else if (row.hasFollowingAssistant) setOpen(false);
    } else {
      setOpen(Boolean(row.defaultOpen));
    }
  }, [groupActive, mode, row.defaultOpen, row.hasFollowingAssistant]);

  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const toggleEntry = useCallback((id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const elapsedSec = useTraceElapsedSeconds(row, groupActive, isVisible);

  // Smart auto-follow scroll + soft top/bottom fade masks for DeepSeek fixed-height viewport.
  // Combines inline maxHeight (frame-0 clamp), dynamic CSS-ready settle, and ResizeObserver so
  // cold-open / slow CSS / resize ALWAYS snaps to bottom unless the user scrolled up.
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const userPausedRef = useRef(false);
  const programmaticScrollRef = useRef(false);
  const [pausedUp, setPausedUp] = useState(false);
  const [fadeMask, setFadeMask] = useState<"none" | "top" | "bottom" | "both">("none");

  const syncScrollMasks = useCallback((fromUserScroll = false) => {
    const el = viewportRef.current;
    if (!el) return;
    const overflow = el.scrollHeight - el.clientHeight > 6;
    if (!overflow) {
      setFadeMask("none");
      userPausedRef.current = false;
      setPausedUp(false);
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
    } else if (atBottom) {
      userPausedRef.current = false;
    }
    setPausedUp(userPausedRef.current);
    if (!atTop && !atBottom) setFadeMask("both");
    else if (!atTop) setFadeMask("top");
    else if (!atBottom) setFadeMask("bottom");
    else setFadeMask("none");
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

  const handleViewportScroll = useCallback(() => {
    syncScrollMasks(true);
  }, [syncScrollMasks]);

  const lastEntryFingerprint = useMemo(() => {
    const last = classified[classified.length - 1];
    return `${classified.length}:${last?.id ?? ""}:${last?.summary.length ?? 0}`;
  }, [classified]);

  const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

  useIsomorphicLayoutEffect(() => {
    if (mode !== "deepseek" || !open) return;
    snapToBottomIfFollowing();
    if (typeof requestAnimationFrame !== "function") return;
    const rafId = requestAnimationFrame(() => {
      snapToBottomIfFollowing();
    });
    return () => cancelAnimationFrame(rafId);
  }, [lastEntryFingerprint, mode, open, snapToBottomIfFollowing]);

  useEffect(() => {
    if (mode !== "deepseek" || !open) return;
    let alive = true;
    const settleAfterCss = () => {
      if (!alive) return;
      snapToBottomIfFollowing();
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          if (alive) snapToBottomIfFollowing();
        });
      }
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
      if (alive) snapToBottomIfFollowing();
    });
    ro.observe(vp);
    return () => {
      alive = false;
      ro.disconnect();
    };
  }, [mode, open, snapToBottomIfFollowing]);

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

  const dsHeader = useMemo(
    () => buildDeepSeekHeaderSummary(row, classified, groupActive),
    [classified, groupActive, row],
  );
  const dsFooter = useMemo(
    () => buildDeepSeekFooterPhase(row, groupActive, elapsedSec),
    [elapsedSec, groupActive, row],
  );
  const t3FilePills = useMemo(
    () => (mode === "t3" ? extractT3FileDiffPills(row.tools) : []),
    [mode, row.tools],
  );

  if (mode === "t3") {
    const activeAction = row.activeStep ? classifyTraceEntry({ kind: "tool", id: row.activeStep.id, step: row.activeStep, ts: row.activeStep.ts }) : null;
    const stepCount = Math.max(classified.length, row.tools.length + row.thoughts.length);
    const settledSec =
      !groupActive && row.endTs > 0 && row.ts > 0 && row.endTs > row.ts
        ? Math.round((row.endTs - row.ts) / 1000)
        : elapsedSec;
    const durLabel = settledSec >= 1 ? formatCompactDuration(settledSec) : "";
    const barTitle = groupActive
      ? activeAction
        ? `${activeAction.verb} · ${activeAction.summary}`
        : dsHeader.leadText
      : row.headline || dsHeader.leadText;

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
            <span className="ctv-t3-ic" aria-hidden="true">
              {groupActive ? (
                activeAction ? <TraceActionIcon kind={activeAction.iconKind} size={13} /> : <Atom size={13} />
              ) : row.failedCount > 0 ? (
                <AlertCircle size={13} />
              ) : (
                <CheckCircle2 size={13} />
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
          <CompactTraceModeSwitcher value="t3" onChange={onModeChange} />
        </div>

        {renderExtras}

        {open ? (
          <div className="ctv-t3-cards" data-testid="compact-trace-t3-cards">
            {classified.map((item, idx) => {
              const isItemOpen = expandedIds.has(item.id);
              const rawEntry = entryById.get(item.id);
              const isLiveThinking =
                item.kind === "thinking" &&
                (item.running || (groupActive && !row.activeStep && idx === classified.length - 1));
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
                    <span className="ctv-ds-ic" aria-hidden="true">
                      <TraceActionIcon kind={item.iconKind} size={13} />
                    </span>
                    <span className="ctv-ds-verb">{isLiveThinking ? "思考中…" : item.verb}</span>
                    <span className="ctv-ds-sep" aria-hidden="true">·</span>
                    <span className="ctv-ds-summary">{item.summary}</span>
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

  // Default: DeepSeek Harness 精简流 (faithful to image-52.png)
  const fadeCls =
    fadeMask === "both"
      ? " has-fade-both"
      : fadeMask === "top"
        ? " has-fade-top"
        : fadeMask === "bottom"
          ? " has-fade-bottom"
          : "";

  return (
    <div
      data-chat-pos={row.pos}
      data-testid="compact-trace-root"
      data-trace-style="deepseek"
      className={`ctv-root mode-deepseek${groupActive ? " is-live" : ""}${row.failedCount > 0 ? " is-error" : ""}`}
    >
      <div className="ctv-ds-head-bar">
        <button
          type="button"
          className="ctv-ds-head-btn"
          data-testid="compact-trace-deepseek-header"
          aria-expanded={open}
          onClick={() => {
            userToggledRef.current = true;
            setOpen((v) => !v);
          }}
        >
          {open ? (
            <ChevronUp size={14} className="ctv-ds-head-chev" aria-hidden="true" />
          ) : (
            <ChevronDown size={14} className="ctv-ds-head-chev" aria-hidden="true" />
          )}
          <span className="ctv-ds-head-lead">{dsHeader.leadText}</span>
          {dsHeader.snippet ? (
            <>
              <span className="ctv-ds-head-dot" aria-hidden="true">·</span>
              <span className="ctv-ds-head-snippet" title={dsHeader.snippet}>
                {dsHeader.snippet}
              </span>
            </>
          ) : null}
        </button>
        <CompactTraceModeSwitcher value="deepseek" onChange={onModeChange} />
      </div>

      {open ? (
        <div className="ctv-ds-stage">
          <div
            ref={viewportRef}
            className={`ctv-ds-viewport${fadeCls}`}
            style={{ maxHeight: `${COMPACT_TRACE_VIEWPORT_MAX_HEIGHT_PX}px`, overflowY: "auto" }}
            data-testid="compact-trace-deepseek-viewport"
            data-autofollow-paused={pausedUp ? "true" : "false"}
            onScroll={handleViewportScroll}
          >
            {classified.map((item, idx) => {
              const isItemOpen = expandedIds.has(item.id);
              const rawEntry = entryById.get(item.id);
              const isLiveThinking =
                item.kind === "thinking" &&
                (item.running || (groupActive && !row.activeStep && idx === classified.length - 1));
              return (
                <div
                  key={item.id}
                  className={`ctv-ds-item${item.kind === "thinking" ? " t3-inline-think-block" : ""}`}
                  data-testid="compact-trace-row"
                  data-thinking-streaming={isLiveThinking ? "true" : undefined}
                >
                  <button
                    type="button"
                    className={`ctv-ds-row${isItemOpen ? " is-open" : ""}${item.running || isLiveThinking ? " is-running" : ""}${item.isError ? " is-error" : ""}`}
                    aria-expanded={isItemOpen}
                    onClick={() => toggleEntry(item.id)}
                  >
                    <span className="ctv-ds-ic" aria-hidden="true">
                      {isItemOpen ? <ChevronDown size={13} /> : <TraceActionIcon kind={item.iconKind} size={13} />}
                    </span>
                    <span className="ctv-ds-verb">{isLiveThinking ? "思考中…" : item.verb}</span>
                    {item.summary ? (
                      <>
                        <span className="ctv-ds-sep" aria-hidden="true">·</span>
                        <span className="ctv-ds-summary" title={item.summary}>
                          {item.summary}
                        </span>
                      </>
                    ) : null}
                    {item.running || isLiveThinking ? <span className="ctv-ds-row-live-dot" aria-hidden="true" /> : null}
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

      <div
        className={`ctv-ds-footer${groupActive ? " is-live" : ""}${dsFooter.phaseKind === "error" ? " is-error" : ""}`}
        data-testid="compact-trace-deepseek-footer"
        data-phase={dsFooter.phaseKind}
      >
        <span className="ctv-ds-footer-ic" aria-hidden="true">
          {groupActive ? (
            <GitFork size={13} />
          ) : dsFooter.phaseKind === "error" ? (
            <AlertCircle size={13} />
          ) : (
            <CheckCircle2 size={13} />
          )}
        </span>
        <span className="truncate">{dsFooter.text}</span>
      </div>
    </div>
  );
});
