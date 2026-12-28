import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Check,
  Code2,
  Copy,
  Info,
  Maximize2,
  RotateCcw,
  Workflow,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { copyToClipboard } from "../lib/bridge";
import { useActiveColorScheme } from "../lib/colorScheme";
import {
  formatMermaidDiagramLabel,
  getCachedMermaidDiagram,
  getCachedMermaidRenderedHeight,
  MERMAID_STREAM_DEBOUNCE_MS,
  MERMAID_ZOOM_DEFAULT,
  MERMAID_ZOOM_MAX,
  MERMAID_ZOOM_MIN,
  MERMAID_ZOOM_STEP,
  normalizeMermaidSource,
  recordMermaidRenderedHeight,
  renderMermaidOffscreen,
  type MermaidCachedDiagram,
  type MermaidColorScheme,
} from "../lib/mermaidRenderer";
import { HighlightedCodeBlock } from "../lib/syntaxHighlight";
import { PocketModal } from "./PocketUI";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

const COPY_FEEDBACK_DURATION_MS = 1400;
/** Pre-fetch margin around the viewport so offscreen historical diagrams render just before scrolling in. */
const MERMAID_VIEWPORT_ROOT_MARGIN = "240px 0px";

export interface MermaidDiagramBlockProps {
  code: string;
  /** True while the enclosing message is actively streaming tokens. */
  streaming?: boolean;
  /** Optional explicit color scheme override; defaults to live `useActiveColorScheme()`. */
  scheme?: MermaidColorScheme;
}

interface CommittedDiagram {
  diagram: MermaidCachedDiagram;
  source: string;
  theme: MermaidColorScheme;
}

export const MermaidDiagramBlock = memo(function MermaidDiagramBlock({
  code,
  streaming = false,
  scheme: schemeProp,
}: MermaidDiagramBlockProps) {
  const detectedScheme = useActiveColorScheme();
  const activeScheme: MermaidColorScheme = schemeProp ?? detectedScheme;
  const normalizedCode = useMemo(() => normalizeMermaidSource(code), [code]);

  // Synchronous O(1) LRU lookup guarantees 0ms first-paint reuse on remount, scroll, or tab switch.
  const cachedHit = useMemo(
    () => getCachedMermaidDiagram(normalizedCode, activeScheme),
    [normalizedCode, activeScheme],
  );

  const [committed, setCommitted] = useState<CommittedDiagram | null>(() =>
    cachedHit
      ? { diagram: cachedHit, source: normalizedCode, theme: activeScheme }
      : null,
  );
  const [viewMode, setViewMode] = useState<"chart" | "code">("chart");
  const [syntaxFallback, setSyntaxFallback] = useState(false);
  const [fallbackNote, setFallbackNote] = useState("");
  const [copied, setCopied] = useState(false);
  const [zoomOpen, setZoomOpen] = useState(false);
  const [zoomScale, setZoomScale] = useState<number>(MERMAID_ZOOM_DEFAULT);
  const [lockedMinHeight, setLockedMinHeight] = useState<number>(0);
  // Defer offscreen historical diagram rendering & theme re-renders until near viewport.
  const [isNearViewport, setIsNearViewport] = useState<boolean>(
    () => typeof IntersectionObserver === "undefined",
  );

  const requestGenRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const stageWrapRef = useRef<HTMLDivElement | null>(null);
  const stageSlotRef = useRef<HTMLDivElement | null>(null);
  const committedRef = useRef<CommittedDiagram | null>(committed);
  committedRef.current = committed;

  // Prefer the exact synchronous LRU cache hit when available; otherwise hold the last valid frame.
  const displayDiagram = cachedHit ?? committed?.diagram ?? null;
  const cachedStageHeight = useMemo(
    () => cachedHit?.renderedHeight || getCachedMermaidRenderedHeight(normalizedCode),
    [cachedHit, normalizedCode],
  );

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  // Track viewport proximity via IntersectionObserver so offscreen diagrams never block the main thread.
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") {
      setIsNearViewport(true);
      return;
    }
    const el = cardRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        setIsNearViewport(entry.isIntersecting);
      },
      { rootMargin: MERMAID_VIEWPORT_ROOT_MARGIN },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  // Release monotonic streaming height lock as soon as streaming ends so short diagrams never retain tall blanks.
  useEffect(() => {
    if (!streaming) {
      setLockedMinHeight(0);
    }
  }, [streaming]);

  // Offscreen double-buffered render pipeline: never unmount previous valid SVG while streaming.
  useEffect(() => {
    if (cachedHit) {
      setCommitted((prev) =>
        prev &&
        prev.source === normalizedCode &&
        prev.theme === activeScheme &&
        prev.diagram.svg === cachedHit.svg
          ? prev
          : { diagram: cachedHit, source: normalizedCode, theme: activeScheme },
      );
      setSyntaxFallback(false);
      setFallbackNote("");
      return;
    }

    if (!normalizedCode) {
      if (!streaming) {
        setCommitted(null);
        setLockedMinHeight(0);
        setSyntaxFallback(true);
        setFallbackNote("图表内容为空，已显示源码视图");
      }
      return;
    }

    // Offscreen non-streaming diagrams wait until scrolled within MERMAID_VIEWPORT_ROOT_MARGIN.
    if (!isNearViewport && !streaming) {
      return;
    }

    let alive = true;
    const gen = ++requestGenRef.current;
    const isStale = () => !alive || requestGenRef.current !== gen;

    const run = async () => {
      const outcome = await renderMermaidOffscreen(normalizedCode, activeScheme, { isStale });
      if (isStale()) return;

      if (outcome.ok) {
        setCommitted({
          diagram: outcome.diagram,
          source: normalizedCode,
          theme: activeScheme,
        });
        setSyntaxFallback(false);
        setFallbackNote("");
        return;
      }

      if (outcome.reason === "cancelled") return;

      // During active streaming, silently preserve the previous valid frame (0 flicker, 0 error DOM).
      if (streaming) {
        return;
      }

      // Finalized message failed parsing -> clear any stale diagram from slot & degrade cleanly to source.
      setCommitted(null);
      setLockedMinHeight(0);
      setSyntaxFallback(true);
      setFallbackNote(
        outcome.reason === "too_large"
          ? outcome.message || "图表内容超出长度上限，已切换为源码视图"
          : "当前 Mermaid 语法暂无法解析，已自动切换为源码视图",
      );
    };

    // Coalesce high-frequency streaming frames once an initial frame is visible; render immediately otherwise.
    const shouldDebounce = streaming && committedRef.current !== null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    if (shouldDebounce) {
      timer = setTimeout(() => {
        timer = null;
        void run();
      }, MERMAID_STREAM_DEBOUNCE_MS);
    } else {
      void run();
    }

    return () => {
      alive = false;
      if (timer !== null) {
        clearTimeout(timer);
      }
    };
  }, [activeScheme, cachedHit, isNearViewport, normalizedCode, streaming]);

  // Record the actual rendered stage height once finalized so remounts/theme switches reserve
  // the exact height on Frame 0 instead of collapsing to the 92px placeholder.
  useIsomorphicLayoutEffect(() => {
    if (typeof window === "undefined" || streaming || !displayDiagram || viewMode !== "chart") return;
    const stage = stageWrapRef.current;
    if (!stage) return;
    const h = Math.ceil(stage.getBoundingClientRect().height);
    if (h > 0) recordMermaidRenderedHeight(normalizedCode, activeScheme, h);
  }, [activeScheme, displayDiagram?.svg, normalizedCode, streaming, viewMode]);

  // Monotonic height locking strictly while `streaming === true` to prevent scroll-jump jitter
  // without leaving residual empty height after switching to a shorter finalized diagram.
  useIsomorphicLayoutEffect(() => {
    if (typeof window === "undefined" || !streaming) return;
    const slot = stageSlotRef.current;
    if (!slot || !displayDiagram) return;

    const measure = () => {
      const rect = slot.getBoundingClientRect();
      const nextHeight = Math.ceil(rect.height);
      if (nextHeight > 0) {
        setLockedMinHeight((prev) => (nextHeight > prev ? nextHeight : prev));
      }
    };

    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(slot);
    return () => ro.disconnect();
  }, [displayDiagram?.svg, streaming]);

  const handleCopy = useCallback(() => {
    void copyToClipboard(code).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, COPY_FEEDBACK_DURATION_MS);
    });
  }, [code]);

  const handleOpenZoom = useCallback(() => {
    if (!displayDiagram) return;
    setZoomScale(MERMAID_ZOOM_DEFAULT);
    setZoomOpen(true);
  }, [displayDiagram]);

  const handleZoomOut = useCallback(() => {
    setZoomScale((prev) => Math.max(MERMAID_ZOOM_MIN, Number((prev - MERMAID_ZOOM_STEP).toFixed(2))));
  }, []);

  const handleZoomIn = useCallback(() => {
    setZoomScale((prev) => Math.min(MERMAID_ZOOM_MAX, Number((prev + MERMAID_ZOOM_STEP).toFixed(2))));
  }, []);

  const handleZoomReset = useCallback(() => {
    setZoomScale(MERMAID_ZOOM_DEFAULT);
  }, []);

  const effectiveView: "chart" | "code" = syntaxFallback ? "code" : viewMode;
  const diagramLabel = formatMermaidDiagramLabel(displayDiagram?.diagramType);
  const statusText = syntaxFallback
    ? "源码视图"
    : streaming
      ? displayDiagram
        ? `${diagramLabel} · 流式同步`
        : "流式渲染中"
      : displayDiagram
        ? diagramLabel
        : "准备图表";

  const cardState = syntaxFallback ? "fallback" : streaming ? "streaming" : displayDiagram ? "ready" : "loading";
  const stageStyle =
    streaming && lockedMinHeight > 0
      ? { minHeight: `${lockedMinHeight + 32}px` }
      : !displayDiagram && cachedStageHeight > 0
        ? { height: `${cachedStageHeight}px`, minHeight: `${cachedStageHeight}px` }
        : undefined;
  const placeholderStyle = !displayDiagram && cachedStageHeight > 0 ? { minHeight: 0 } : undefined;
  const zoomWidthPercent = Math.round(zoomScale * 100);

  return (
    <div
      ref={cardRef}
      className="md-mermaid-card"
      data-testid="mermaid-diagram-card"
      data-mermaid-state={cardState}
      data-mermaid-theme={activeScheme}
      data-mermaid-visible={isNearViewport ? "true" : "false"}
      data-hp-mermaid-foreground="true"
    >
      <div className="md-mermaid-bar">
        <div className="md-mermaid-left">
          <span
            className={`md-mermaid-dot${
              syntaxFallback ? " is-fallback" : streaming ? " is-streaming" : ""
            }`}
            aria-hidden="true"
          />
          <span className="md-mermaid-title">Mermaid</span>
          <span className="md-mermaid-status" data-testid="mermaid-status-text">
            {statusText}
          </span>
        </div>

        <div className="md-mermaid-actions">
          <div className="md-mermaid-seg" role="tablist" aria-label="图表视图切换">
            <button
              type="button"
              role="tab"
              aria-selected={effectiveView === "chart"}
              className={`md-mermaid-seg-btn${effectiveView === "chart" ? " is-active" : ""}`}
              data-testid="mermaid-tab-chart"
              disabled={syntaxFallback}
              onClick={() => setViewMode("chart")}
            >
              <Workflow size={12} aria-hidden="true" />
              <span>图表</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveView === "code"}
              className={`md-mermaid-seg-btn${effectiveView === "code" ? " is-active" : ""}`}
              data-testid="mermaid-tab-code"
              onClick={() => setViewMode("code")}
            >
              <Code2 size={12} aria-hidden="true" />
              <span>源码</span>
            </button>
          </div>

          <button
            type="button"
            className={`md-mermaid-action-btn${copied ? " is-copied" : ""}`}
            data-testid="mermaid-copy-btn"
            aria-label="复制 Mermaid 源码"
            onClick={handleCopy}
          >
            {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>

          <button
            type="button"
            className="md-mermaid-action-btn"
            data-testid="mermaid-zoom-btn"
            aria-label="放大查看图表"
            disabled={!displayDiagram || syntaxFallback}
            onClick={handleOpenZoom}
          >
            <Maximize2 size={12} aria-hidden="true" />
            <span>放大</span>
          </button>
        </div>
      </div>

      {effectiveView === "chart" ? (
        <div
          ref={stageWrapRef}
          className="md-mermaid-stage"
          data-testid="mermaid-canvas-wrap"
          style={stageStyle}
        >
          {displayDiagram ? (
            <div
              ref={stageSlotRef}
              className="md-mermaid-svg-slot"
              data-testid="mermaid-svg-slot"
              dangerouslySetInnerHTML={{ __html: displayDiagram.svg }}
            />
          ) : (
            <div className="md-mermaid-placeholder" data-testid="mermaid-placeholder" style={placeholderStyle}>
              <span>{streaming ? "正在流式构建 Mermaid 图表…" : "正在渲染 Mermaid 图表…"}</span>
            </div>
          )}
        </div>
      ) : (
        <div className="md-mermaid-code-wrap" data-testid="mermaid-code-view">
          {syntaxFallback && fallbackNote ? (
            <div className="md-mermaid-fallback-note" data-testid="mermaid-fallback-note" role="note">
              <Info size={13} aria-hidden="true" />
              <span>{fallbackNote}</span>
            </div>
          ) : null}
          <HighlightedCodeBlock code={code} language="mermaid" className="md-pre mono" />
        </div>
      )}

      {displayDiagram ? (
        <PocketModal
          open={zoomOpen}
          onOpenChange={setZoomOpen}
          title="Mermaid 全尺寸预览"
          hideHeader
          width={1080}
          className="md-mermaid-zoom-dialog"
        >
          <div className="md-mermaid-zoom-head" data-testid="mermaid-zoom-modal">
            <div className="md-mermaid-zoom-title">
              <Workflow size={14} aria-hidden="true" />
              <span className="truncate">Mermaid 全尺寸预览 · {diagramLabel}</span>
            </div>
            <div className="md-mermaid-zoom-controls" data-testid="mermaid-zoom-toolbar">
              <button
                type="button"
                className="md-mermaid-action-btn"
                data-testid="mermaid-zoom-out"
                aria-label="缩小"
                disabled={zoomScale <= MERMAID_ZOOM_MIN}
                onClick={handleZoomOut}
              >
                <ZoomOut size={12} aria-hidden="true" />
                <span>缩小</span>
              </button>
              <span className="md-mermaid-zoom-readout mono" data-testid="mermaid-zoom-readout">
                {zoomWidthPercent}%
              </span>
              <button
                type="button"
                className="md-mermaid-action-btn"
                data-testid="mermaid-zoom-in"
                aria-label="放大比例"
                disabled={zoomScale >= MERMAID_ZOOM_MAX}
                onClick={handleZoomIn}
              >
                <ZoomIn size={12} aria-hidden="true" />
                <span>放大</span>
              </button>
              <button
                type="button"
                className="md-mermaid-action-btn"
                data-testid="mermaid-zoom-reset"
                aria-label="重置缩放"
                disabled={zoomScale === MERMAID_ZOOM_DEFAULT}
                onClick={handleZoomReset}
              >
                <RotateCcw size={12} aria-hidden="true" />
                <span>重置</span>
              </button>
              <button
                type="button"
                className={`md-mermaid-action-btn${copied ? " is-copied" : ""}`}
                data-testid="mermaid-zoom-copy"
                aria-label="复制源码"
                onClick={handleCopy}
              >
                {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                <span>{copied ? "已复制" : "复制"}</span>
              </button>
              <button
                type="button"
                className="md-mermaid-action-btn"
                data-testid="mermaid-zoom-close-btn"
                aria-label="关闭预览"
                onClick={() => setZoomOpen(false)}
              >
                <X size={12} aria-hidden="true" />
                <span>关闭</span>
              </button>
            </div>
          </div>
          <div className="md-mermaid-zoom-body" data-testid="mermaid-zoom-body">
            <div className="md-mermaid-zoom-canvas">
              <div
                className="md-mermaid-zoom-inner"
                style={{ width: `${zoomWidthPercent}%`, maxWidth: `${Math.round(980 * zoomScale)}px` }}
                dangerouslySetInnerHTML={{ __html: displayDiagram.svg }}
              />
            </div>
          </div>
        </PocketModal>
      ) : null}
    </div>
  );
});
