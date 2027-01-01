import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import {
  ArrowUpRight,
  Check,
  Circle,
  Copy,
  Download,
  Eraser,
  Highlighter,
  Pencil,
  Redo2,
  Square,
  Trash2,
  Type,
  Undo2,
  X,
} from "lucide-react";
import {
  MARKUP_COLORS,
  MARKUP_DEFAULT_COLOR,
  MARKUP_DEFAULT_FONT_SIZE,
  MARKUP_DEFAULT_STROKE_WIDTH,
  MARKUP_FONT_FAMILY,
  MARKUP_FONT_SIZES,
  MARKUP_STROKE_WIDTHS,
  MARKUP_TOOLS,
  beginTextEdit,
  canRedoSession,
  canUndoSession,
  cancelGesture,
  cancelTextEdit,
  clampDpr,
  clearSession,
  commitTextEdit,
  computeCanvasDimensions,
  createCanvasTextInkBoxMeasurer,
  createMarkupSession,
  endGesture,
  getActiveDrawShape,
  getVisibleShapes,
  handleMarkupGlobalKeyDown,
  handleTextInputKeyDown,
  moveGesture,
  redoSession,
  renderShape,
  renderShapes,
  scaleShape,
  selectDownscaledExport,
  startDrawGesture,
  startEraseGesture,
  textHaloColor,
  undoSession,
  type MarkupDragShape,
  type MarkupPoint,
  type MarkupSessionState,
  type MarkupShape,
  type MarkupTool,
} from "../lib/browserMarkup";
import { isImeComposingEvent } from "../lib/browserUx";
import {
  PocketBadge,
  PocketButton,
  PocketIconButton,
  PocketSelect,
  fs,
  overlayStore,
  useToast,
  type SelectOption,
} from "./PocketUI";

import type { BrowserMarkupExport } from "../lib/browserMarkupExport";
export type { BrowserMarkupExport } from "../lib/browserMarkupExport";

export interface BrowserMarkupOverlayProps {
  /** Base screenshot data URL or object URL to annotate. */
  imageSrc: string;
  /** Optional width/height hint before image natural dimensions load. */
  initialWidth?: number;
  initialHeight?: number;
  /** Maximum exported pixel count (default: 4_000_000). */
  maxPixels?: number;
  /** Maximum exported PNG decoded byte budget (default: 4 MB). */
  maxBytes?: number;
  /** Primary confirm button label (default: "完成标注"). */
  confirmLabel?: string;
  /** Hide native browser surface via overlayStore while mounted (default: true). */
  hideNativeOverlay?: boolean;
  /** Called with the composited PNG export when user confirms. */
  onConfirm: (result: BrowserMarkupExport) => void | Promise<void>;
  /** Optional custom copy handler; defaults to writing PNG to system clipboard. */
  onCopy?: (result: BrowserMarkupExport) => void | Promise<void>;
  /** Optional custom download handler; defaults to triggering a browser PNG download. */
  onDownload?: (result: BrowserMarkupExport) => void | Promise<void>;
  /** Called when user exits markup mode via close button or Escape. */
  onClose: () => void;
}

const DEFAULT_MAX_PIXELS = 4_000_000;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

const TOOL_LABELS: Record<MarkupTool, string> = {
  pen: "画笔",
  highlight: "荧光笔",
  arrow: "箭头",
  rect: "矩形",
  ellipse: "椭圆",
  text: "文字",
  eraser: "橡皮擦",
};

const COLOR_LABELS: Record<string, string> = {
  "#ef4444": "红色",
  "#f97316": "橙色",
  "#eab308": "黄色",
  "#22c55e": "绿色",
  "#3b82f6": "蓝色",
  "#111827": "炭黑",
  "#ffffff": "纯白",
};

const WIDTH_LABELS: Record<number, string> = {
  2: "细 (2px)",
  4: "中 (4px)",
  8: "粗 (8px)",
};

function renderToolIcon(tool: MarkupTool): ReactNode {
  switch (tool) {
    case "pen":
      return <Pencil size={14} />;
    case "highlight":
      return <Highlighter size={14} />;
    case "arrow":
      return <ArrowUpRight size={14} />;
    case "rect":
      return <Square size={14} />;
    case "ellipse":
      return <Circle size={14} />;
    case "text":
      return <Type size={14} />;
    case "eraser":
      return <Eraser size={14} />;
  }
}

function detectIsMac(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform ?? navigator.platform ?? navigator.userAgent ?? "";
  return /mac|iphone|ipad|ipod/i.test(platform);
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

function fitContainedFrame(
  boxW: number,
  boxH: number,
  imgW: number,
  imgH: number,
): { width: number; height: number } {
  const safeBoxW = Math.max(1, boxW);
  const safeBoxH = Math.max(1, boxH);
  const safeImgW = Math.max(1, imgW);
  const safeImgH = Math.max(1, imgH);
  const scale = Math.min(safeBoxW / safeImgW, safeBoxH / safeImgH);
  return {
    width: Math.max(1, Math.floor(safeImgW * scale)),
    height: Math.max(1, Math.floor(safeImgH * scale)),
  };
}

async function copyPngDataUrlToClipboard(dataUrl: string): Promise<void> {
  if (typeof navigator === "undefined" || !navigator.clipboard) {
    throw new Error("当前环境不支持剪贴板写入");
  }
  const res = await fetch(dataUrl);
  const blob = await res.blob();
  if (typeof ClipboardItem !== "undefined" && navigator.clipboard.write) {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    return;
  }
  throw new Error("当前浏览器不支持图片剪贴板写入");
}

function downloadPngDataUrl(dataUrl: string): void {
  if (typeof document === "undefined") return;
  const link = document.createElement("a");
  link.href = dataUrl;
  link.download = `browser-markup-${Date.now()}.png`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

const rootStyle: CSSProperties = {
  position: "absolute",
  inset: 0,
  zIndex: 40,
  display: "flex",
  flexDirection: "column",
  background: "var(--page)",
  color: "var(--ink)",
  overflow: "hidden",
  userSelect: "none",
};

const toolbarWrapStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
  flexWrap: "wrap",
  padding: "8px 12px",
  background: "var(--glass-strong)",
  borderBottom: "1px solid var(--divider)",
  backdropFilter: "blur(14px)",
  flex: "none",
  minWidth: 0,
};

const toolbarGroupStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 4,
  flexWrap: "wrap",
  minWidth: 0,
};

const dividerStyle: CSSProperties = {
  width: 1,
  height: 18,
  background: "var(--divider)",
  margin: "0 4px",
  flex: "none",
};

const stageAreaStyle: CSSProperties = {
  position: "relative",
  flex: "1 1 0",
  minWidth: 0,
  minHeight: 0,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: 16,
  background: "var(--surface-2)",
  overflow: "hidden",
};

const frameStyleBase: CSSProperties = {
  position: "relative",
  borderRadius: "var(--r-sm)",
  overflow: "hidden",
  boxShadow: "var(--shadow-lg)",
  border: "1px solid var(--line-pink)",
  background: "var(--surface)",
  flex: "none",
};

export function BrowserMarkupOverlay({
  imageSrc,
  initialWidth = 1280,
  initialHeight = 720,
  maxPixels = DEFAULT_MAX_PIXELS,
  maxBytes = DEFAULT_MAX_BYTES,
  confirmLabel = "完成标注",
  hideNativeOverlay = true,
  onConfirm,
  onCopy,
  onDownload,
  onClose,
}: BrowserMarkupOverlayProps) {
  const toast = useToast();
  const isMac = useMemo(() => detectIsMac(), []);

  const [tool, setTool] = useState<MarkupTool>("pen");
  const [color, setColor] = useState<string>(MARKUP_DEFAULT_COLOR);
  const [strokeWidth, setStrokeWidth] = useState<number>(MARKUP_DEFAULT_STROKE_WIDTH);
  const [fontSize, setFontSize] = useState<number>(MARKUP_DEFAULT_FONT_SIZE);
  const [session, setSession] = useState<MarkupSessionState>(() => createMarkupSession());
  const [textDraft, setTextDraft] = useState("");
  const [exporting, setExporting] = useState(false);
  const [imgError, setImgError] = useState(false);

  useEffect(() => {
    setImgError(false);
  }, [imageSrc]);

  const [stageBox, setStageBox] = useState({ width: initialWidth, height: initialHeight });
  const [naturalSize, setNaturalSize] = useState({ width: initialWidth, height: initialHeight });
  const [logicalSize, setLogicalSize] = useState<{ width: number; height: number } | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textInputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const textSettledRef = useRef(false);
  const shapeSeqRef = useRef(0);

  const sessionRef = useRef(session);
  sessionRef.current = session;
  const textDraftRef = useRef(textDraft);
  textDraftRef.current = textDraft;
  const styleRef = useRef({ color, fontSize });
  styleRef.current = { color, fontSize };

  // Hide native CEF NSView layer while the screenshot markup canvas sits on top.
  useEffect(() => {
    if (!hideNativeOverlay) return;
    overlayStore.set((prev) => ({ open: prev.open + 1 }));
    return () => {
      overlayStore.set((prev) => ({ open: Math.max(0, prev.open - 1) }));
    };
  }, [hideNativeOverlay]);

  // Measure available stage container so canvas aligns 1:1 with the contained screenshot.
  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const w = Math.max(120, el.clientWidth - 32);
      const h = Math.max(120, el.clientHeight - 32);
      setStageBox({ width: w, height: h });
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const frameSize = useMemo(
    () => fitContainedFrame(stageBox.width, stageBox.height, naturalSize.width, naturalSize.height),
    [naturalSize.height, naturalSize.width, stageBox.height, stageBox.width],
  );

  // Keep logical coordinate space synced to CSS frame size while empty, and locked once drawing starts
  // so resizing the window preserves exact alignment of existing strokes over the screenshot.
  const isCanvasEmpty =
    session.doc.shapes.length === 0 && session.gesture === null && session.pendingText === null;
  useEffect(() => {
    if (isCanvasEmpty || logicalSize === null) {
      setLogicalSize((prev) =>
        prev && prev.width === frameSize.width && prev.height === frameSize.height
          ? prev
          : { width: frameSize.width, height: frameSize.height },
      );
    }
  }, [frameSize.height, frameSize.width, isCanvasEmpty, logicalSize]);

  const coordSpace = logicalSize ?? frameSize;
  const displayScaleX = frameSize.width / Math.max(1, coordSpace.width);
  const displayScaleY = frameSize.height / Math.max(1, coordSpace.height);
  const displayScale = Math.min(displayScaleX, displayScaleY);

  const dpr = clampDpr(typeof window !== "undefined" ? window.devicePixelRatio : 1);

  const nextShapeId = useCallback((prefix: string): string => {
    shapeSeqRef.current += 1;
    return `${prefix}-${Date.now()}-${shapeSeqRef.current}`;
  }, []);

  const getTextMeasurer = useCallback(() => {
    const ctx = canvasRef.current?.getContext("2d");
    return ctx ? createCanvasTextInkBoxMeasurer(ctx) : undefined;
  }, []);

  const commitActiveText = useCallback(
    (raw: string) => {
      if (textSettledRef.current) return;
      textSettledRef.current = true;
      const { color: currentColor, fontSize: currentFontSize } = styleRef.current;
      setSession((prev) =>
        prev.pendingText
          ? commitTextEdit(prev, raw, {
              id: nextShapeId("text"),
              color: currentColor,
              fontSize: currentFontSize,
            })
          : prev,
      );
      setTextDraft("");
    },
    [nextShapeId],
  );

  const cancelActiveText = useCallback(() => {
    textSettledRef.current = true;
    setSession((prev) => cancelTextEdit(prev));
    setTextDraft("");
  }, []);

  // Auto-focus inline text box whenever a pending text anchor opens.
  useEffect(() => {
    if (!session.pendingText) return;
    textSettledRef.current = false;
    composingRef.current = false;
    setTextDraft(session.pendingText.initial);
    const raf = requestAnimationFrame(() => {
      textInputRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [session.pendingText]);

  // Global keyboard shortcuts: Escape cancels pending text first, then exits; Cmd/Ctrl+Z undo/redo.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposingEvent(e) || composingRef.current) return;
      const result = handleMarkupGlobalKeyDown(sessionRef.current, {
        key: e.key,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        isMac,
        isEditableTarget: isEditableEventTarget(e.target),
        isComposing: e.isComposing || composingRef.current,
        keyCode: e.keyCode,
      });
      if (result.action === "ignore") return;
      e.preventDefault();
      e.stopPropagation();
      if (result.action === "cancel-text") {
        textSettledRef.current = true;
        setTextDraft("");
        setSession(result.nextState);
        return;
      }
      if (result.action === "exit-markup") {
        onClose();
        return;
      }
      setSession(result.nextState);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isMac, onClose]);

  const visibleShapes = useMemo(() => getVisibleShapes(session), [session]);
  const activeDrawShape = useMemo(() => getActiveDrawShape(session), [session]);

  // Render committed + live shapes onto HiDPI backing canvas.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dims = computeCanvasDimensions(frameSize.width, frameSize.height, dpr);
    if (canvas.width !== dims.width || canvas.height !== dims.height) {
      canvas.width = dims.width;
      canvas.height = dims.height;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(dims.scale * displayScaleX, 0, 0, dims.scale * displayScaleY, 0, 0);
    renderShapes(ctx, visibleShapes);
    if (activeDrawShape) {
      renderShape(ctx, activeDrawShape);
    }
  }, [
    activeDrawShape,
    displayScaleX,
    displayScaleY,
    dpr,
    frameSize.height,
    frameSize.width,
    visibleShapes,
  ]);

  const pointFromPointerEvent = (e: ReactPointerEvent<HTMLCanvasElement>): MarkupPoint => {
    const rect = e.currentTarget.getBoundingClientRect();
    const cssX = e.clientX - rect.left;
    const cssY = e.clientY - rect.top;
    return {
      x: cssX / Math.max(0.001, displayScaleX),
      y: cssY / Math.max(0.001, displayScaleY),
    };
  };

  const handlePointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    const point = pointFromPointerEvent(e);

    if (sessionRef.current.pendingText) {
      commitActiveText(textDraftRef.current);
      return;
    }

    if (tool === "text") {
      setSession((prev) => beginTextEdit(prev, point));
      return;
    }

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events without active pointer capture support.
    }

    if (tool === "eraser") {
      const measurer = getTextMeasurer();
      setSession((prev) => startEraseGesture(prev, e.pointerId, point, measurer));
      return;
    }

    const id = nextShapeId(tool);
    const initialShape: MarkupDragShape =
      tool === "pen" || tool === "highlight"
        ? { id, kind: tool, color, width: strokeWidth, points: [point] }
        : { id, kind: tool, color, width: strokeWidth, from: point, to: point };

    setSession((prev) => startDrawGesture(prev, e.pointerId, initialShape));
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!sessionRef.current.gesture) return;
    const point = pointFromPointerEvent(e);
    const measurer = sessionRef.current.gesture.kind === "erase" ? getTextMeasurer() : undefined;
    setSession((prev) => moveGesture(prev, e.pointerId, point, measurer));
  };

  const handlePointerUp = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!sessionRef.current.gesture) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore if capture was already released.
      }
    }
    setSession((prev) => endGesture(prev, e.pointerId));
  };

  const handlePointerCancel = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!sessionRef.current.gesture) return;
    setSession((prev) => cancelGesture(prev, e.pointerId));
  };

  const handleTextKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingEvent(e) || composingRef.current) return;
    const decision = handleTextInputKeyDown({
      key: e.key,
      isComposing: e.nativeEvent.isComposing || composingRef.current,
    });
    if (decision === "commit") {
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent.stopPropagation();
      commitActiveText(textDraft);
    } else if (decision === "cancel") {
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent.stopPropagation();
      cancelActiveText();
    }
  };

  const buildExport = useCallback(async (): Promise<BrowserMarkupExport> => {
    let workingSession = sessionRef.current;
    if (workingSession.pendingText) {
      textSettledRef.current = true;
      workingSession = commitTextEdit(workingSession, textDraftRef.current, {
        id: nextShapeId("text"),
        color: styleRef.current.color,
        fontSize: styleRef.current.fontSize,
      });
      setSession(workingSession);
      setTextDraft("");
    }

    const committedShapes: readonly MarkupShape[] = workingSession.doc.shapes;
    const cssWidth = Math.max(1, coordSpace.width);
    const cssHeight = Math.max(1, coordSpace.height);
    const imgEl = imgRef.current;
    if (imgError || !imgEl || !imgEl.complete || imgEl.naturalWidth <= 0 || imgEl.naturalHeight <= 0) {
      throw new Error("基础截图加载失败，无法导出标注图像");
    }
    const naturalScale = imgEl.naturalWidth / cssWidth;
    const outputScale = clampDpr(Math.max(dpr, naturalScale));

    const exportResult = await selectDownscaledExport({
      cssWidth,
      cssHeight,
      outputScale,
      maxPixels,
      maxBytes,
      encodeAtScale: (width, height) => {
        const offscreen = document.createElement("canvas");
        offscreen.width = width;
        offscreen.height = height;
        const ctx = offscreen.getContext("2d");
        if (!ctx) {
          throw new Error("无法创建离屏画布上下文");
        }
        if (imgEl && imgEl.complete && imgEl.naturalWidth > 0) {
          ctx.drawImage(imgEl, 0, 0, width, height);
        }
        const factor = width / cssWidth;
        const scaled = committedShapes.map((shape) => scaleShape(shape, factor));
        renderShapes(ctx, scaled);
        return offscreen.toDataURL("image/png");
      },
    });

    return {
      ...exportResult,
      shapeCount: committedShapes.length,
    };
  }, [coordSpace.height, coordSpace.width, dpr, imgError, maxBytes, maxPixels, nextShapeId]);

  const handleConfirm = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const exported = await buildExport();
      await onConfirm(exported);
    } catch (err) {
      toast((err as Error)?.message || "导出标注截图失败", true);
    } finally {
      setExporting(false);
    }
  };

  const handleCopy = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const exported = await buildExport();
      if (onCopy) {
        await onCopy(exported);
      } else {
        await copyPngDataUrlToClipboard(exported.dataUrl);
        toast("已复制标注截图到剪贴板");
      }
    } catch (err) {
      toast((err as Error)?.message || "复制标注截图失败", true);
    } finally {
      setExporting(false);
    }
  };

  const handleDownload = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const exported = await buildExport();
      if (onDownload) {
        await onDownload(exported);
      } else {
        downloadPngDataUrl(exported.dataUrl);
        toast("已保存标注 PNG");
      }
    } catch (err) {
      toast((err as Error)?.message || "保存标注 PNG 失败", true);
    } finally {
      setExporting(false);
    }
  };

  const fontSizeOptions = useMemo<SelectOption[]>(
    () =>
      MARKUP_FONT_SIZES.map((size) => ({
        value: String(size),
        label: `${size}px`,
      })),
    [],
  );

  const showColors = tool !== "eraser";
  const showStrokeWidths = tool !== "eraser" && tool !== "text";
  const showFontSizes = tool === "text";
  const undoShortcut = isMac ? "⌘Z" : "Ctrl+Z";
  const redoShortcut = isMac ? "⇧⌘Z" : "Ctrl+Shift+Z";

  const pendingText = session.pendingText;
  const pendingLeft = pendingText
    ? Math.max(4, Math.min(Math.max(4, frameSize.width - 184), pendingText.x * displayScaleX))
    : 0;
  const pendingTop = pendingText
    ? Math.max(4, Math.min(Math.max(4, frameSize.height - 44), pendingText.y * displayScaleY))
    : 0;

  return (
    <div
      style={rootStyle}
      data-testid="browser-markup-overlay"
      role="region"
      aria-label="截图画板标注"
    >
      <div style={toolbarWrapStyle}>
        <div style={toolbarGroupStyle}>
          {MARKUP_TOOLS.map((item) => (
            <PocketIconButton
              key={item}
              size="sm"
              active={tool === item}
              tooltip={TOOL_LABELS[item]}
              aria-label={TOOL_LABELS[item]}
              aria-pressed={tool === item}
              onClick={() => {
                if (sessionRef.current.pendingText) {
                  commitActiveText(textDraftRef.current);
                }
                setTool(item);
              }}
            >
              {renderToolIcon(item)}
            </PocketIconButton>
          ))}

          {showColors ? (
            <>
              <span style={dividerStyle} aria-hidden="true" />
              <div
                style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
                role="group"
                aria-label="标注颜色"
              >
                {MARKUP_COLORS.map((swatch) => {
                  const selected = color === swatch;
                  const label = COLOR_LABELS[swatch] ?? swatch;
                  return (
                    <button
                      key={swatch}
                      type="button"
                      title={label}
                      aria-label={label}
                      aria-pressed={selected}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => setColor(swatch)}
                      style={{
                        width: 18,
                        height: 18,
                        padding: 0,
                        borderRadius: "var(--r-pill)",
                        backgroundColor: swatch,
                        border:
                          swatch === "#ffffff"
                            ? "1px solid var(--divider)"
                            : "1px solid transparent",
                        boxShadow: selected
                          ? "0 0 0 2px var(--surface), 0 0 0 4px var(--primary)"
                          : "none",
                        cursor: "pointer",
                        transition: "transform 120ms var(--ease-out), box-shadow 120ms var(--ease-out)",
                        transform: selected ? "scale(1.1)" : "scale(1)",
                      }}
                    />
                  );
                })}
              </div>
            </>
          ) : null}

          {showStrokeWidths ? (
            <>
              <span style={dividerStyle} aria-hidden="true" />
              <div
                style={{ display: "inline-flex", alignItems: "center", gap: 3 }}
                role="group"
                aria-label="线宽"
              >
                {MARKUP_STROKE_WIDTHS.map((w) => {
                  const dotSize = w + 3;
                  return (
                    <PocketIconButton
                      key={w}
                      size="sm"
                      active={strokeWidth === w}
                      tooltip={WIDTH_LABELS[w] ?? `${w}px`}
                      aria-label={WIDTH_LABELS[w] ?? `${w}px`}
                      aria-pressed={strokeWidth === w}
                      onClick={() => setStrokeWidth(w)}
                    >
                      <span
                        aria-hidden="true"
                        style={{
                          width: dotSize,
                          height: dotSize,
                          borderRadius: "var(--r-pill)",
                          backgroundColor: "currentColor",
                          display: "inline-block",
                        }}
                      />
                    </PocketIconButton>
                  );
                })}
              </div>
            </>
          ) : null}

          {showFontSizes ? (
            <>
              <span style={dividerStyle} aria-hidden="true" />
              <div style={{ width: 88 }}>
                <PocketSelect
                  size="sm"
                  mono
                  ariaLabel="文字字号"
                  value={String(fontSize)}
                  options={fontSizeOptions}
                  onValueChange={(next) => {
                    const parsed = Number(next);
                    if (Number.isFinite(parsed) && parsed > 0) {
                      setFontSize(parsed);
                    }
                  }}
                />
              </div>
            </>
          ) : null}

          <span style={dividerStyle} aria-hidden="true" />

          <PocketIconButton
            size="sm"
            tooltip={`撤销 (${undoShortcut})`}
            aria-label="撤销"
            disabled={!canUndoSession(session)}
            onClick={() => setSession((prev) => undoSession(prev))}
          >
            <Undo2 size={14} />
          </PocketIconButton>
          <PocketIconButton
            size="sm"
            tooltip={`重做 (${redoShortcut})`}
            aria-label="重做"
            disabled={!canRedoSession(session)}
            onClick={() => setSession((prev) => redoSession(prev))}
          >
            <Redo2 size={14} />
          </PocketIconButton>
          <PocketIconButton
            size="sm"
            tooltip="清空全部标注"
            aria-label="清空全部标注"
            disabled={
              session.doc.shapes.length === 0 && !session.gesture && !session.pendingText
            }
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              textSettledRef.current = true;
              setTextDraft("");
              setSession((prev) => clearSession(prev));
            }}
          >
            <Trash2 size={14} />
          </PocketIconButton>
        </div>

        <div style={toolbarGroupStyle}>
          {visibleShapes.length > 0 ? (
            <PocketBadge tone="pink" className="mono">
              {visibleShapes.length} 处标注
            </PocketBadge>
          ) : null}
          <PocketIconButton
            size="sm"
            tooltip="复制标注截图"
            aria-label="复制标注截图"
            disabled={exporting}
            onClick={() => void handleCopy()}
          >
            <Copy size={14} />
          </PocketIconButton>
          <PocketIconButton
            size="sm"
            tooltip="保存 PNG"
            aria-label="保存 PNG"
            disabled={exporting}
            onClick={() => void handleDownload()}
          >
            <Download size={14} />
          </PocketIconButton>
          <PocketButton
            size="sm"
            variant="primary"
            disabled={exporting}
            onClick={() => void handleConfirm()}
          >
            <Check size={13} />
            <span>{exporting ? "导出中…" : confirmLabel}</span>
          </PocketButton>
          <PocketIconButton
            size="sm"
            tooltip="退出标注 (Esc)"
            aria-label="退出标注"
            disabled={exporting}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onClose}
          >
            <X size={14} />
          </PocketIconButton>
        </div>
      </div>

      <div ref={stageRef} style={stageAreaStyle}>
        <div
          style={{
            ...frameStyleBase,
            width: frameSize.width,
            height: frameSize.height,
          }}
        >
          <img
            ref={imgRef}
            src={imageSrc}
            alt="待标注页面截图"
            draggable={false}
            onLoad={(e) => {
              const target = e.currentTarget;
              if (target.naturalWidth > 0 && target.naturalHeight > 0) {
                setImgError(false);
                setNaturalSize({
                  width: target.naturalWidth,
                  height: target.naturalHeight,
                });
              } else {
                setImgError(true);
              }
            }}
            onError={() => {
              setImgError(true);
            }}
            style={{
              display: imgError ? "none" : "block",
              width: "100%",
              height: "100%",
              objectFit: "contain",
              pointerEvents: "none",
            }}
          />

          {imgError ? (
            <div
              role="alert"
              data-testid="browser-markup-img-error"
              style={{
                position: "absolute",
                inset: 0,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: 10,
                padding: 20,
                background: "var(--surface)",
                color: "var(--muted)",
                fontSize: fs(13),
                textAlign: "center",
                zIndex: 5,
              }}
            >
              <span>截图加载失败或内容为空，请退出后重新截取</span>
              <PocketButton size="sm" variant="primary" onClick={onClose}>
                关闭标注
              </PocketButton>
            </div>
          ) : null}

          <canvas
            ref={canvasRef}
            data-testid="browser-markup-canvas"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerCancel}
            onLostPointerCapture={handlePointerCancel}
            style={{
              position: "absolute",
              inset: 0,
              width: "100%",
              height: "100%",
              touchAction: "none",
              cursor:
                tool === "text"
                  ? "text"
                  : tool === "eraser"
                    ? "cell"
                    : "crosshair",
            }}
          />

          {pendingText ? (
            <input
              ref={textInputRef}
              type="text"
              className="pk-input"
              aria-label="输入标注文字"
              placeholder="输入文字，Enter 确认"
              value={textDraft}
              onChange={(e) => setTextDraft(e.target.value)}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={() => {
                composingRef.current = false;
              }}
              onKeyDown={handleTextKeyDown}
              onBlur={() => commitActiveText(textDraft)}
              style={{
                appearance: "none",
                position: "absolute",
                left: pendingLeft,
                top: pendingTop,
                minWidth: 160,
                maxWidth: Math.max(160, frameSize.width - pendingLeft - 8),
                padding: "4px 8px",
                fontFamily: MARKUP_FONT_FAMILY,
                fontSize: `${Math.max(12, Math.round(fontSize * displayScale))}px`,
                fontWeight: 600,
                lineHeight: 1.25,
                color,
                background: "var(--glass-strong)",
                border: "1.5px solid var(--primary)",
                borderRadius: "var(--r-xs)",
                boxShadow: `var(--shadow-sm), 0 0 0 1px ${textHaloColor(color)}`,
                outline: "none",
                zIndex: 2,
              }}
            />
          ) : null}
        </div>
      </div>

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          padding: "5px 12px",
          background: "var(--surface)",
          borderTop: "1px solid var(--divider)",
          fontSize: fs(11),
          color: "var(--muted)",
          flex: "none",
          minWidth: 0,
        }}
      >
        <span className="truncate" style={{ minWidth: 0 }}>
          {tool === "text"
            ? "点击画布添加文字，Enter 确认，Esc 取消编辑"
            : tool === "eraser"
              ? "点击移除最上层标注，或拖拽擦除沿途标注"
              : "在截图上拖拽绘制标注"}
        </span>
        <span className="mono" style={{ flex: "none" }}>
          {undoShortcut} 撤销 · {redoShortcut} 重做 · Esc 退出
        </span>
      </div>
    </div>
  );
}
