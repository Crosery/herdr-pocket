import { useEffect, useMemo, useRef, useState } from "react";
import {
  Camera,
  ChevronDown,
  ChevronUp,
  Copy,
  Crosshair,
  ImagePlus,
  MessageSquarePlus,
  Send,
  Trash2,
  X,
} from "lucide-react";
import {
  ANNOTATION_INTENTS,
  ANNOTATION_LIMITS,
  buildAnnotationPinMarkers,
  formatAnnotationsMarkdown,
  resolveAnnotationAnchor,
  resolveTargetViewportRect,
  type AnnotationIntent,
  type AnnotationRect,
  type BrowserAnnotation,
  type ElementGrabPayload,
  type GrabModeState,
  type OverlayViewportState,
} from "../lib/browserAnnotations";
import { isImeComposingEvent } from "../lib/browserUx";
import { native } from "../lib/native";
import {
  PocketBadge,
  PocketButton,
  PocketIconButton,
  PocketSwitch,
  PocketTextarea,
  fs,
} from "./PocketUI";

export interface BrowserAnnotationOverlayProps {
  browserPageId: string;
  currentUrl: string;
  stageRect: AnnotationRect | null;
  viewport: OverlayViewportState;
  grabState: GrabModeState;
  annotations: readonly BrowserAnnotation[];
  limitReached: boolean;
  hoveredPayload?: ElementGrabPayload | null;
  defaultTrayOpen?: boolean;
  selectedAnnotationId?: string | null;
  onSelectedAnnotationChange?: (id: string | null) => void;
  hidePickShield?: boolean;
  hidePins?: boolean;
  hideTray?: boolean;
  showGrabConfirmationSheet?: boolean;
  onPickAtPoint: (point: { x: number; y: number; viaContextMenu: boolean }) => void;
  onAddAnnotation: (input: {
    comment: string;
    intent: AnnotationIntent;
    payload: ElementGrabPayload;
    imagePaths?: string[];
  }) => { ok: boolean; reason?: "limit-reached" | "empty-comment" };
  onUpdateAnnotation: (
    annotationId: string,
    patch: { comment?: string; intent?: AnnotationIntent; imagePaths?: string[] },
  ) => void;
  onDeleteAnnotation: (annotationId: string) => void;
  onClearAnnotations: () => void;
  onCancelPending: () => void;
  onCopyGrabContext: (payload: ElementGrabPayload) => void;
  onCopyGrabScreenshot?: (payload: ElementGrabPayload) => void;
  onAttachGrabToAgent?: (payload: ElementGrabPayload) => void;
  onSendToAgent: (markdown: string, deliveredIds: string[]) => Promise<boolean> | boolean;
  onDisarm: () => void;
}

const POPOVER_WIDTH = 352;
const POPOVER_HEIGHT = 256;

const INTENT_LABELS: Record<AnnotationIntent, string> = {
  change: "修改建议",
  question: "疑问说明",
};

function clampPopoverPosition(
  anchorX: number,
  anchorY: number,
  side: "bottom" | "top" | "right" | "left",
  containerW: number,
  containerH: number,
): { left: number; top: number } {
  const pad = 12;
  let left = anchorX - POPOVER_WIDTH / 2;
  let top = anchorY + 10;

  if (side === "top") {
    left = anchorX - POPOVER_WIDTH / 2;
    top = anchorY - POPOVER_HEIGHT - 10;
  } else if (side === "right") {
    left = anchorX + 10;
    top = anchorY - POPOVER_HEIGHT / 2;
  } else if (side === "left") {
    left = anchorX - POPOVER_WIDTH - 10;
    top = anchorY - POPOVER_HEIGHT / 2;
  }

  const maxLeft = Math.max(pad, containerW - POPOVER_WIDTH - pad);
  const maxTop = Math.max(pad, containerH - POPOVER_HEIGHT - pad);

  return {
    left: Math.min(maxLeft, Math.max(pad, left)),
    top: Math.min(maxTop, Math.max(pad, top)),
  };
}

export function BrowserAnnotationOverlay({
  currentUrl,
  stageRect,
  viewport,
  grabState,
  annotations,
  limitReached,
  hoveredPayload,
  defaultTrayOpen = false,
  selectedAnnotationId,
  onSelectedAnnotationChange,
  hidePickShield = false,
  hidePins = false,
  hideTray = false,
  showGrabConfirmationSheet = false,
  onPickAtPoint,
  onAddAnnotation,
  onUpdateAnnotation,
  onDeleteAnnotation,
  onClearAnnotations,
  onCancelPending,
  onCopyGrabContext,
  onCopyGrabScreenshot,
  onAttachGrabToAgent,
  onSendToAgent,
  onDisarm,
}: BrowserAnnotationOverlayProps) {
  const [internalEditingId, setInternalEditingId] = useState<string | null>(null);
  const isEditingControlled = selectedAnnotationId !== undefined;
  const editingId = isEditingControlled ? selectedAnnotationId : internalEditingId;
  const setEditingId = (next: string | null | ((prev: string | null) => string | null)) => {
    const resolved = typeof next === "function" ? next(editingId) : next;
    if (!isEditingControlled) setInternalEditingId(resolved);
    onSelectedAnnotationChange?.(resolved);
  };
  const [draftComment, setDraftComment] = useState("");
  const [draftIntent, setDraftIntent] = useState<AnnotationIntent>("change");
  const [draftImages, setDraftImages] = useState<string[]>([]);
  const [formError, setFormError] = useState<string | null>(null);
  const [trayOpen, setTrayOpen] = useState(() => Boolean(defaultTrayOpen));
  const [includeDiagnostics, setIncludeDiagnostics] = useState(false);
  const [sending, setSending] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (defaultTrayOpen) setTrayOpen(true);
  }, [defaultTrayOpen]);

  const editingAnnotation = useMemo(
    () => (editingId ? annotations.find((a) => a.id === editingId) ?? null : null),
    [annotations, editingId],
  );

  // Sync draft fields whenever a new pending payload or existing annotation is selected
  useEffect(() => {
    if (grabState.pendingAnnotation) {
      setEditingId(null);
      setDraftComment("");
      setDraftIntent("change");
      setDraftImages([]);
      setFormError(null);
      return;
    }
    if (editingAnnotation) {
      setDraftComment(editingAnnotation.comment);
      setDraftIntent(editingAnnotation.intent);
      setDraftImages([...editingAnnotation.imagePaths]);
      setFormError(null);
    }
  }, [editingAnnotation, grabState.pendingAnnotation]);

  // Clear stale editingId if annotation was deleted/delivered
  useEffect(() => {
    if (editingId && !editingAnnotation) {
      setEditingId(null);
    }
  }, [editingAnnotation, editingId]);

  const pinMarkers = useMemo(
    () => buildAnnotationPinMarkers(annotations, currentUrl || null),
    [annotations, currentUrl],
  );

  const containerRect: AnnotationRect = useMemo(
    () => ({
      x: 0,
      y: 0,
      width: Math.max(1, stageRect?.width ?? 960),
      height: Math.max(1, stageRect?.height ?? 540),
    }),
    [stageRect?.height, stageRect?.width],
  );

  const activePopoverPayload = grabState.pendingAnnotation ?? editingAnnotation?.payload ?? null;

  const popoverAnchor = useMemo(() => {
    if (!activePopoverPayload) return null;
    const anchor = resolveAnnotationAnchor({
      payload: activePopoverPayload,
      containerRect,
      webviewRect: containerRect,
      viewport,
      popoverHeight: POPOVER_HEIGHT,
      popoverWidth: POPOVER_WIDTH,
    });
    const pos = clampPopoverPosition(
      anchor.x,
      anchor.y,
      anchor.side,
      containerRect.width,
      containerRect.height,
    );
    return { ...anchor, ...pos };
  }, [activePopoverPayload, containerRect, viewport]);

  const contextMenuAnchor = useMemo(() => {
    if (!grabState.contextMenuOpen || !grabState.selectedPayload) return null;
    const anchor = resolveAnnotationAnchor({
      payload: grabState.selectedPayload,
      containerRect,
      webviewRect: containerRect,
      viewport,
      popoverHeight: 112,
      popoverWidth: 224,
    });
    const left = Math.min(Math.max(12, containerRect.width - 236), Math.max(12, anchor.x - 112));
    const top = Math.min(Math.max(12, containerRect.height - 124), Math.max(12, anchor.y + 8));
    return { left, top };
  }, [containerRect, grabState.contextMenuOpen, grabState.selectedPayload, viewport]);

  const highlightBox = useMemo(() => {
    const targetPayload = activePopoverPayload ?? hoveredPayload ?? null;
    if (!targetPayload) return null;
    const rect = resolveTargetViewportRect(targetPayload, viewport);
    const effVw =
      viewport.viewportWidth && viewport.viewportWidth > 0
        ? viewport.viewportWidth
        : targetPayload.page.viewportWidth > 0
          ? targetPayload.page.viewportWidth
          : containerRect.width;
    const scale = effVw > 0 ? containerRect.width / effVw : 1;
    return {
      left: rect.x * scale,
      top: rect.y * scale,
      width: Math.max(12, rect.width * scale),
      height: Math.max(12, rect.height * scale),
      label: targetPayload.target.selector || targetPayload.target.tagName || "element",
    };
  }, [activePopoverPayload, containerRect.width, hoveredPayload, viewport]);

  const isArmed = grabState.status === "armed";
  const grabSheetPayload =
    showGrabConfirmationSheet &&
    grabState.status === "confirming" &&
    grabState.intent === "copy" &&
    grabState.selectedPayload &&
    !grabState.contextMenuOpen &&
    !grabState.pendingAnnotation
      ? grabState.selectedPayload
      : null;

  const grabSheetAnchor = useMemo(() => {
    if (!grabSheetPayload) return null;
    const anchor = resolveAnnotationAnchor({
      payload: grabSheetPayload,
      containerRect,
      webviewRect: containerRect,
      viewport,
      popoverHeight: 168,
      popoverWidth: POPOVER_WIDTH,
    });
    return clampPopoverPosition(
      anchor.x,
      anchor.y,
      anchor.side,
      containerRect.width,
      containerRect.height,
    );
  }, [containerRect, grabSheetPayload, viewport]);

  const showOverlay =
    (isArmed && !hidePickShield) ||
    (!hidePins && pinMarkers.length > 0) ||
    activePopoverPayload !== null ||
    contextMenuAnchor !== null ||
    grabSheetPayload !== null ||
    (!hideTray && annotations.length > 0);

  if (!showOverlay) return null;

  const handleAttachImage = async () => {
    const picked = await native.pickFile().catch(() => null);
    if (picked) {
      setDraftImages((prev) => (prev.includes(picked) ? prev : [...prev, picked]));
      return;
    }
    fileInputRef.current?.click();
  };

  const handleSavePopover = () => {
    const trimmed = draftComment.trim();
    if (!trimmed) {
      setFormError("请输入批注说明");
      return;
    }
    if (grabState.pendingAnnotation) {
      const res = onAddAnnotation({
        comment: trimmed,
        intent: draftIntent,
        payload: grabState.pendingAnnotation,
        imagePaths: draftImages,
      });
      if (!res.ok) {
        setFormError(
          res.reason === "limit-reached"
            ? `单页最多添加 ${ANNOTATION_LIMITS.annotationsMaxPerPage} 条批注`
            : "请输入批注说明",
        );
        return;
      }
      setDraftComment("");
      setDraftImages([]);
      setFormError(null);
      return;
    }
    if (editingAnnotation) {
      onUpdateAnnotation(editingAnnotation.id, {
        comment: trimmed,
        intent: draftIntent,
        imagePaths: draftImages,
      });
      setEditingId(null);
      setFormError(null);
    }
  };

  const handleSendAll = async () => {
    if (annotations.length === 0 || sending) return;
    setSending(true);
    try {
      const markdown = formatAnnotationsMarkdown(annotations, { includeDiagnostics });
      const deliveredIds = annotations.map((a) => a.id);
      const ok = await onSendToAgent(markdown, deliveredIds);
      if (ok) {
        setTrayOpen(false);
        setEditingId(null);
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      data-testid="browser-annotation-overlay"
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 20,
        pointerEvents: "none",
        overflow: "hidden",
      }}
    >
      {/* Hidden native file input fallback for reference image attachments */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        style={{ display: "none" }}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          if (files.length > 0) {
            setDraftImages((prev) => [
              ...prev,
              ...files.map((f) => f.name).filter((name) => !prev.includes(name)),
            ]);
          }
          e.target.value = "";
        }}
      />

      {/* Armed element-pick capture shield */}
      {isArmed && !hidePickShield ? (
        <div
          data-testid="browser-annotation-pick-shield"
          style={{
            position: "absolute",
            inset: 0,
            pointerEvents: "auto",
            cursor: "crosshair",
            background: "color-mix(in srgb, var(--primary) 4%, transparent)",
          }}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            const bounds = e.currentTarget.getBoundingClientRect();
            onPickAtPoint({
              x: Math.round(e.clientX - bounds.left),
              y: Math.round(e.clientY - bounds.top),
              viaContextMenu: false,
            });
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            const bounds = e.currentTarget.getBoundingClientRect();
            onPickAtPoint({
              x: Math.round(e.clientX - bounds.left),
              y: Math.round(e.clientY - bounds.top),
              viaContextMenu: true,
            });
          }}
        >
          <div
            style={{
              position: "absolute",
              top: 10,
              left: "50%",
              transform: "translateX(-50%)",
              display: "inline-flex",
              alignItems: "center",
              gap: 8,
              padding: "5px 10px",
              borderRadius: 999,
              border: "1px solid var(--line-pink)",
              background: "var(--surface)",
              boxShadow: "var(--shadow)",
              color: "var(--ink)",
              fontSize: fs(12),
              fontWeight: 600,
              pointerEvents: "auto",
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {grabState.intent === "annotate" ? (
              <MessageSquarePlus size={14} style={{ color: "var(--primary)" }} />
            ) : (
              <Crosshair size={14} style={{ color: "var(--primary)" }} />
            )}
            <span>
              {grabState.intent === "annotate"
                ? "点击页面元素添加批注 · Esc 退出"
                : "点击抓取元素上下文 · 右键更多 · C/S 快捷复制 · Esc 退出"}
            </span>
            <PocketIconButton size="sm" aria-label="退出选取模式" onClick={onDisarm}>
              <X size={12} />
            </PocketIconButton>
          </div>
        </div>
      ) : null}

      {/* Target highlight box */}
      {highlightBox ? (
        <div
          aria-hidden="true"
          style={{
            position: "absolute",
            left: highlightBox.left,
            top: highlightBox.top,
            width: highlightBox.width,
            height: highlightBox.height,
            border: "2px solid var(--primary)",
            background: "color-mix(in srgb, var(--primary) 12%, transparent)",
            borderRadius: 6,
            pointerEvents: "none",
          }}
        >
          <span
            className="mono truncate"
            style={{
              position: "absolute",
              left: 0,
              bottom: "calc(100% + 4px)",
              maxWidth: 260,
              padding: "1px 6px",
              borderRadius: 5,
              background: "var(--primary)",
              color: "var(--on-primary)",
              fontSize: fs(10.5),
              fontWeight: 700,
            }}
          >
            {highlightBox.label}
          </span>
        </div>
      ) : null}

      {/* Numbered pin markers 1..N */}
      {!hidePins
        ? pinMarkers.map((marker) => {
        const ann = annotations.find((a) => a.id === marker.id);
        if (!ann) return null;
        const rect = resolveTargetViewportRect(ann.payload, viewport);
        const effVw =
          viewport.viewportWidth && viewport.viewportWidth > 0
            ? viewport.viewportWidth
            : ann.payload.page.viewportWidth > 0
              ? ann.payload.page.viewportWidth
              : containerRect.width;
        const scale = effVw > 0 ? containerRect.width / effVw : 1;
        const pinX = Math.min(
          Math.max(14, containerRect.width - 14),
          Math.max(14, (rect.x + rect.width) * scale),
        );
        const pinY = Math.min(
          Math.max(14, containerRect.height - 14),
          Math.max(14, rect.y * scale),
        );
        const selected = editingId === marker.id;

        return (
          <button
            key={marker.id}
            type="button"
            data-testid={`annotation-pin-${marker.badge}`}
            aria-label={`批注 #${marker.badge}: ${ann.comment.slice(0, 40)}`}
            title={`#${marker.badge} ${ann.comment}`}
            className="mono"
            style={{
              position: "absolute",
              left: pinX,
              top: pinY,
              transform: "translate(-50%, -50%)",
              width: 24,
              height: 24,
              borderRadius: 999,
              border: selected ? "2px solid var(--accent-text)" : "2px solid var(--surface)",
              background: "var(--primary)",
              color: "var(--on-primary)",
              fontSize: fs(11),
              fontWeight: 800,
              display: "grid",
              placeItems: "center",
              boxShadow: selected ? "var(--ring-focus)" : "var(--shadow-sm)",
              cursor: "pointer",
              pointerEvents: "auto",
              padding: 0,
            }}
            onClick={(e) => {
              e.stopPropagation();
              setEditingId((prev) => (prev === marker.id ? null : marker.id));
            }}
          >
            {marker.badge}
          </button>
        );
      })
        : null}

      {/* Grab confirmation sheet (Copy / Screenshot / Attach to AI) */}
      {grabSheetPayload && grabSheetAnchor ? (
        <div
          role="dialog"
          aria-label="已抓取页面元素"
          data-testid="browser-grab-confirmation-sheet"
          style={{
            position: "absolute",
            left: grabSheetAnchor.left,
            top: grabSheetAnchor.top,
            width: POPOVER_WIDTH,
            maxWidth: "calc(100% - 24px)",
            padding: 12,
            borderRadius: 12,
            border: "1px solid var(--line-pink)",
            background: "var(--surface)",
            boxShadow: "var(--shadow-lg)",
            color: "var(--ink)",
            pointerEvents: "auto",
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
              <PocketBadge tone="pink">
                <span className="mono">{grabSheetPayload.target.tagName || "el"}</span>
              </PocketBadge>
              <span
                className="mono truncate"
                style={{ fontSize: fs(11.5), color: "var(--muted)", minWidth: 0 }}
                title={grabSheetPayload.target.selector}
              >
                {grabSheetPayload.target.selector || grabSheetPayload.target.elementPath}
              </span>
            </div>
            <PocketIconButton size="sm" aria-label="关闭元素抓取面板" onClick={onDisarm}>
              <X size={13} />
            </PocketIconButton>
          </div>

          {grabSheetPayload.target.textSnippet ? (
            <div
              className="truncate"
              style={{
                padding: "5px 8px",
                borderRadius: 7,
                background: "var(--surface-2)",
                border: "1px solid var(--divider)",
                fontSize: fs(11.5),
                color: "var(--muted)",
              }}
            >
              {grabSheetPayload.target.textSnippet}
            </div>
          ) : null}

          <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
            <PocketButton
              size="sm"
              variant="soft"
              onClick={() => onCopyGrabContext(grabSheetPayload)}
            >
              <Copy size={12} />
              <span>复制上下文</span>
              <span className="mono" style={{ opacity: 0.72 }}>C</span>
            </PocketButton>
            {onCopyGrabScreenshot ? (
              <PocketButton
                size="sm"
                variant="soft"
                onClick={() => onCopyGrabScreenshot(grabSheetPayload)}
              >
                <Camera size={12} />
                <span>复制截图</span>
                <span className="mono" style={{ opacity: 0.72 }}>S</span>
              </PocketButton>
            ) : null}
            {onAttachGrabToAgent ? (
              <PocketButton
                size="sm"
                variant="primary"
                onClick={() => onAttachGrabToAgent(grabSheetPayload)}
              >
                <Send size={12} />
                <span>发给 Agent</span>
              </PocketButton>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Right-click grab context menu */}
      {contextMenuAnchor && grabState.selectedPayload ? (
        <div
          role="menu"
          aria-label="元素抓取操作"
          data-testid="browser-grab-context-menu"
          style={{
            position: "absolute",
            left: contextMenuAnchor.left,
            top: contextMenuAnchor.top,
            width: 224,
            padding: 6,
            borderRadius: 10,
            border: "1px solid var(--divider)",
            background: "var(--surface)",
            boxShadow: "var(--shadow-lg)",
            pointerEvents: "auto",
            display: "flex",
            flexDirection: "column",
            gap: 2,
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            className="aib-menu-item"
            onClick={() => onCopyGrabContext(grabState.selectedPayload!)}
          >
            <span className="aib-menu-icon is-page">
              <Copy size={13} />
            </span>
            <span className="aib-menu-label">复制元素上下文</span>
            <span className="aib-menu-meta mono">C</span>
          </button>
          {onCopyGrabScreenshot ? (
            <button
              type="button"
              role="menuitem"
              className="aib-menu-item"
              onClick={() => onCopyGrabScreenshot(grabState.selectedPayload!)}
            >
              <span className="aib-menu-icon is-window">
                <Camera size={13} />
              </span>
              <span className="aib-menu-label">复制元素截图</span>
              <span className="aib-menu-meta mono">S</span>
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Anchored annotation comment popover (add or edit) */}
      {popoverAnchor && activePopoverPayload ? (
        <div
          role="dialog"
          aria-label={grabState.pendingAnnotation ? "添加页面批注" : "编辑页面批注"}
          data-testid="browser-annotation-popover"
          style={{
            position: "absolute",
            left: popoverAnchor.left,
            top: popoverAnchor.top,
            width: POPOVER_WIDTH,
            maxWidth: "calc(100% - 24px)",
            padding: 12,
            borderRadius: 12,
            border: "1px solid var(--line-pink)",
            background: "var(--surface)",
            boxShadow: "var(--shadow-lg)",
            color: "var(--ink)",
            pointerEvents: "auto",
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <div style={{ display: "flex", flexDirection: "column", minWidth: 0, flex: "1 1 auto" }}>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                <PocketBadge tone="pink">
                  <span className="mono">{activePopoverPayload.target.tagName || "el"}</span>
                </PocketBadge>
                <span
                  className="mono truncate"
                  style={{ fontSize: fs(11.5), color: "var(--muted)", minWidth: 0 }}
                  title={activePopoverPayload.target.selector}
                >
                  {activePopoverPayload.target.selector || activePopoverPayload.target.elementPath}
                </span>
              </div>
              {activePopoverPayload.target.sourceFile ? (
                <span
                  className="mono truncate"
                  style={{ fontSize: fs(10.5), color: "var(--faint)", marginTop: 2 }}
                >
                  {activePopoverPayload.target.sourceFile}
                </span>
              ) : null}
            </div>
            <PocketIconButton
              size="sm"
              aria-label="关闭批注弹层"
              onClick={() => {
                if (grabState.pendingAnnotation) onCancelPending();
                else setEditingId(null);
              }}
            >
              <X size={13} />
            </PocketIconButton>
          </div>

          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <div className="segmented" role="tablist" aria-label="批注意图">
              {ANNOTATION_INTENTS.map((intent) => (
                <button
                  key={intent}
                  type="button"
                  role="tab"
                  aria-selected={draftIntent === intent}
                  className={draftIntent === intent ? "active" : undefined}
                  onClick={() => setDraftIntent(intent)}
                >
                  {INTENT_LABELS[intent]}
                </button>
              ))}
            </div>
            <span className="mono" style={{ fontSize: fs(10.5), color: "var(--faint)" }}>
              {draftComment.length}/{ANNOTATION_LIMITS.annotationCommentMaxLength}
            </span>
          </div>

          <PocketTextarea
            autoFocus
            rows={3}
            maxLength={ANNOTATION_LIMITS.annotationCommentMaxLength}
            value={draftComment}
            placeholder={
              draftIntent === "change"
                ? "描述希望修改的视觉、排版或交互细节…"
                : "输入对该元素的疑问或需要确认的行为…"
            }
            aria-label="批注内容"
            style={{ width: "100%", fontSize: fs(12), resize: "vertical", minHeight: 68 }}
            onChange={(e) => {
              setDraftComment(e.target.value);
              if (formError) setFormError(null);
            }}
            onKeyDown={(e) => {
              if (isImeComposingEvent(e)) return;
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                handleSavePopover();
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                if (grabState.pendingAnnotation) onCancelPending();
                else setEditingId(null);
              }
            }}
          />

          {draftImages.length > 0 ? (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
              {draftImages.map((imgPath) => (
                <span
                  key={imgPath}
                  className="mono"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    maxWidth: "100%",
                    padding: "2px 6px",
                    borderRadius: 6,
                    background: "var(--surface-2)",
                    border: "1px solid var(--divider)",
                    fontSize: fs(10.5),
                    color: "var(--muted)",
                  }}
                >
                  <span className="truncate" style={{ maxWidth: 220 }}>
                    {imgPath.split(/[\\/]/).pop() || imgPath}
                  </span>
                  <button
                    type="button"
                    aria-label={`移除参考图 ${imgPath}`}
                    style={{
                      border: 0,
                      background: "transparent",
                      color: "var(--faint)",
                      cursor: "pointer",
                      padding: 0,
                      display: "grid",
                      placeItems: "center",
                    }}
                    onClick={() => setDraftImages((prev) => prev.filter((p) => p !== imgPath))}
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
          ) : null}

          {formError || (grabState.pendingAnnotation && limitReached) ? (
            <div
              role="alert"
              style={{
                padding: "5px 8px",
                borderRadius: 7,
                background: "var(--blush-soft)",
                color: "var(--blush-text)",
                fontSize: fs(11.5),
              }}
            >
              {formError || `单页最多添加 ${ANNOTATION_LIMITS.annotationsMaxPerPage} 条批注`}
            </div>
          ) : null}

          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <PocketButton size="sm" variant="ghost" onClick={() => void handleAttachImage()}>
                <ImagePlus size={12} />
                <span>参考图</span>
              </PocketButton>
              {editingAnnotation ? (
                <PocketButton
                  size="sm"
                  variant="danger"
                  onClick={() => {
                    onDeleteAnnotation(editingAnnotation.id);
                    setEditingId(null);
                  }}
                >
                  <Trash2 size={12} />
                  <span>删除</span>
                </PocketButton>
              ) : null}
            </div>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <PocketButton
                size="sm"
                variant="ghost"
                onClick={() => {
                  if (grabState.pendingAnnotation) onCancelPending();
                  else setEditingId(null);
                }}
              >
                取消
              </PocketButton>
              <PocketButton
                size="sm"
                variant="primary"
                disabled={Boolean(grabState.pendingAnnotation && limitReached)}
                onClick={handleSavePopover}
              >
                {grabState.pendingAnnotation ? "添加批注" : "保存修改"}
              </PocketButton>
            </div>
          </div>
        </div>
      ) : null}

      {/* Floating bottom-right annotations summary & Send-to-Agent bar */}
      {!hideTray && annotations.length > 0 ? (
        <div
          data-testid="browser-annotations-tray"
          style={{
            position: "absolute",
            right: 12,
            bottom: 12,
            pointerEvents: "auto",
            display: "flex",
            flexDirection: "column",
            alignItems: "flex-end",
            gap: 8,
            maxWidth: "min(380px, calc(100% - 24px))",
          }}
        >
          {trayOpen ? (
            <div
              style={{
                width: 360,
                maxWidth: "100%",
                maxHeight: 280,
                display: "flex",
                flexDirection: "column",
                borderRadius: 12,
                border: "1px solid var(--divider)",
                background: "var(--surface)",
                boxShadow: "var(--shadow-lg)",
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  padding: "7px 10px",
                  borderBottom: "1px solid var(--divider)",
                  background: "var(--surface-2)",
                }}
              >
                <span style={{ fontWeight: 700, fontSize: fs(12) }}>
                  页面批注清单 ({annotations.length}/{ANNOTATION_LIMITS.annotationsMaxPerPage})
                </span>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <span style={{ fontSize: fs(11), color: "var(--muted)" }}>诊断信息</span>
                  <PocketSwitch
                    checked={includeDiagnostics}
                    onCheckedChange={setIncludeDiagnostics}
                    label="附带诊断信息"
                  />
                </div>
              </div>

              <div style={{ flex: "1 1 auto", overflowY: "auto", padding: 6 }}>
                {annotations.map((ann, idx) => (
                  <div
                    key={ann.id}
                    style={{
                      display: "flex",
                      alignItems: "flex-start",
                      gap: 8,
                      padding: "6px 8px",
                      borderRadius: 8,
                      background: editingId === ann.id ? "var(--accent-soft)" : "transparent",
                    }}
                  >
                    <button
                      type="button"
                      className="mono"
                      style={{
                        width: 20,
                        height: 20,
                        borderRadius: 999,
                        border: 0,
                        background: "var(--primary)",
                        color: "var(--on-primary)",
                        fontSize: fs(10.5),
                        fontWeight: 800,
                        flex: "none",
                        cursor: "pointer",
                      }}
                      onClick={() => setEditingId(ann.id)}
                    >
                      {idx + 1}
                    </button>
                    <button
                      type="button"
                      style={{
                        flex: "1 1 auto",
                        minWidth: 0,
                        textAlign: "left",
                        border: 0,
                        background: "transparent",
                        color: "var(--ink)",
                        padding: 0,
                        cursor: "pointer",
                      }}
                      onClick={() => setEditingId(ann.id)}
                    >
                      <div className="truncate" style={{ fontSize: fs(12), fontWeight: 600 }}>
                        {ann.comment}
                      </div>
                      <div
                        className="mono truncate"
                        style={{ fontSize: fs(10.5), color: "var(--faint)", marginTop: 2 }}
                      >
                        {INTENT_LABELS[ann.intent]} · {ann.payload.target.selector || ann.payload.target.tagName}
                      </div>
                    </button>
                    <PocketIconButton
                      size="sm"
                      aria-label={`删除批注 #${idx + 1}`}
                      onClick={() => onDeleteAnnotation(ann.id)}
                    >
                      <Trash2 size={12} />
                    </PocketIconButton>
                  </div>
                ))}
              </div>

              {confirmClear ? (
                <div
                  className="inline-alert"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    padding: "6px 10px",
                    borderTop: "1px solid var(--divider)",
                    background: "var(--blush-soft)",
                    color: "var(--blush-text)",
                    fontSize: fs(11.5),
                  }}
                >
                  <span>确认清空本页全部批注？</span>
                  <div style={{ display: "inline-flex", gap: 4 }}>
                    <PocketButton size="sm" variant="ghost" onClick={() => setConfirmClear(false)}>
                      取消
                    </PocketButton>
                    <PocketButton
                      size="sm"
                      variant="danger"
                      onClick={() => {
                        setConfirmClear(false);
                        setEditingId(null);
                        onClearAnnotations();
                      }}
                    >
                      清空
                    </PocketButton>
                  </div>
                </div>
              ) : (
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                    padding: "6px 10px",
                    borderTop: "1px solid var(--divider)",
                    background: "var(--surface-2)",
                  }}
                >
                  <PocketButton size="sm" variant="ghost" onClick={() => setConfirmClear(true)}>
                    <Trash2 size={12} />
                    <span>清空</span>
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant="soft"
                    onClick={() => {
                      const md = formatAnnotationsMarkdown(annotations, { includeDiagnostics });
                      void onSendToAgent(md, []);
                    }}
                  >
                    <Copy size={12} />
                    <span>复制 Markdown</span>
                  </PocketButton>
                </div>
              )}
            </div>
          ) : null}

          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              padding: "5px 8px",
              borderRadius: 999,
              border: "1px solid var(--line-pink)",
              background: "var(--surface)",
              boxShadow: "var(--shadow)",
            }}
          >
            <PocketButton
              size="sm"
              variant="ghost"
              onClick={() => setTrayOpen((v) => !v)}
            >
              <MessageSquarePlus size={13} />
              <span className="mono">{annotations.length}</span>
              <span>条批注</span>
              {trayOpen ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
            </PocketButton>
            <PocketButton
              size="sm"
              variant="primary"
              disabled={sending}
              onClick={() => void handleSendAll()}
            >
              <Send size={12} />
              <span>{sending ? "发送中…" : "发送给 Agent"}</span>
            </PocketButton>
          </div>
        </div>
      ) : null}
    </div>
  );
}
