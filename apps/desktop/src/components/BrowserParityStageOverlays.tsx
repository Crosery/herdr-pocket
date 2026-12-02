import {
  AlertTriangle,
  Camera,
  ChevronDown,
  ChevronUp,
  Crosshair,
  MessageSquarePlus,
  RefreshCw,
  Send,
  X,
} from "lucide-react";
import {
  formatAnnotationsMarkdown,
  type AnnotationIntent,
  type AnnotationRect,
  type BrowserAnnotation,
  type ElementGrabPayload,
  type GrabModeState,
  type OverlayViewportState,
} from "../lib/browserAnnotations";
import { describeBrowserLoadFailure } from "../lib/browserEngineAdapter";
import type { BrowserLoadFailureState } from "../lib/useBrowserParityController";
import type {
  BrowserHistoryClearRange,
  BrowserHistoryState,
  FindInPageState,
} from "../lib/browserUx";
import { BrowserAnnotationOverlay } from "./BrowserAnnotationOverlay";
import { BrowserFindBar } from "./BrowserFindBar";
import { BrowserHistoryPopover } from "./BrowserHistoryPopover";
import { BrowserMarkupOverlay, type BrowserMarkupExport } from "./BrowserMarkupOverlay";
import { PocketButton, PocketIconButton, fs } from "./PocketUI";

export interface BrowserParityStageOverlaysProps {
  browserPageId: string;
  currentUrl: string;
  stageRect: AnnotationRect | null;
  viewport: OverlayViewportState;

  // Frozen backdrop preview behind popovers/comment cards when native WKWebView hides
  showFrozenBackdrop?: boolean;
  frozenBackdropSrc?: string | null;

  // Find in page (pass mountFindBar=false when docked outside hostRef)
  mountFindBar?: boolean;
  findState: FindInPageState;
  onFindQueryChange: (q: string) => void;
  onFindCommitQuery: (q: string) => void;
  onFindNext: () => void;
  onFindPrev: () => void;
  onFindClose: () => void;

  // Element grab & annotations
  grabState: GrabModeState;
  hoveredPayload?: ElementGrabPayload | null;
  annotations: readonly BrowserAnnotation[];
  annotationLimitReached: boolean;
  selectedAnnotationId?: string | null;
  onSelectedAnnotationChange?: (id: string | null) => void;
  defaultTrayOpen?: boolean;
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
  onSendAnnotationsToAgent: (markdown: string, deliveredIds: string[]) => Promise<boolean> | boolean;
  onDisarmGrab: () => void;

  // 7-tool screenshot markup
  markupOpen: boolean;
  markupImageSrc: string | null;
  markupCapturing: boolean;
  markupCaptureError: string | null;
  onConfirmMarkup: (exported: BrowserMarkupExport) => void | Promise<void>;
  onRetryMarkupCapture: () => void;
  onCloseMarkup: () => void;

  // Load-error classification & retry banner
  loadFailure: BrowserLoadFailureState | null;
  onRetryLoad: () => void;
  onDismissLoadFailure: () => void;

  // Shared browser history popover
  historyOpen: boolean;
  historyPos: { left: number; top: number } | null;
  historyState: BrowserHistoryState;
  onHistoryNavigate: (url: string) => void;
  onHistoryRemove: (url: string) => void;
  onHistoryUndo: () => void;
  onHistoryClearRange: (range: BrowserHistoryClearRange) => void;
  onHistoryClose: () => void;
}

export function BrowserParityStageOverlays({
  browserPageId,
  currentUrl,
  stageRect,
  viewport,
  showFrozenBackdrop = false,
  frozenBackdropSrc = null,
  mountFindBar = true,
  findState,
  onFindQueryChange,
  onFindCommitQuery,
  onFindNext,
  onFindPrev,
  onFindClose,
  grabState,
  hoveredPayload,
  annotations,
  annotationLimitReached,
  selectedAnnotationId,
  onSelectedAnnotationChange,
  defaultTrayOpen = false,
  hidePickShield = false,
  hidePins = false,
  hideTray = false,
  showGrabConfirmationSheet = true,
  onPickAtPoint,
  onAddAnnotation,
  onUpdateAnnotation,
  onDeleteAnnotation,
  onClearAnnotations,
  onCancelPending,
  onCopyGrabContext,
  onCopyGrabScreenshot,
  onAttachGrabToAgent,
  onSendAnnotationsToAgent,
  onDisarmGrab,
  markupOpen,
  markupImageSrc,
  markupCapturing,
  markupCaptureError,
  onConfirmMarkup,
  onRetryMarkupCapture,
  onCloseMarkup,
  loadFailure,
  onRetryLoad,
  onDismissLoadFailure,
  historyOpen,
  historyPos,
  historyState,
  onHistoryNavigate,
  onHistoryRemove,
  onHistoryUndo,
  onHistoryClearRange,
  onHistoryClose,
}: BrowserParityStageOverlaysProps) {
  return (
    <>
      {showFrozenBackdrop && frozenBackdropSrc ? (
        <img
          className="web-frozen-backdrop"
          src={frozenBackdropSrc}
          alt=""
          aria-hidden="true"
          data-testid="browser-frozen-backdrop"
        />
      ) : null}

      {mountFindBar ? (
        <BrowserFindBar
          state={findState}
          onQueryChange={onFindQueryChange}
          onCommitQuery={onFindCommitQuery}
          onFindNext={onFindNext}
          onFindPrev={onFindPrev}
          onClose={onFindClose}
        />
      ) : null}

      <BrowserAnnotationOverlay
        browserPageId={browserPageId}
        currentUrl={currentUrl}
        stageRect={stageRect}
        viewport={viewport}
        grabState={grabState}
        annotations={annotations}
        limitReached={annotationLimitReached}
        hoveredPayload={hoveredPayload}
        defaultTrayOpen={defaultTrayOpen}
        selectedAnnotationId={selectedAnnotationId}
        onSelectedAnnotationChange={onSelectedAnnotationChange}
        hidePickShield={hidePickShield}
        hidePins={hidePins}
        hideTray={hideTray}
        showGrabConfirmationSheet={showGrabConfirmationSheet}
        onPickAtPoint={onPickAtPoint}
        onAddAnnotation={onAddAnnotation}
        onUpdateAnnotation={onUpdateAnnotation}
        onDeleteAnnotation={onDeleteAnnotation}
        onClearAnnotations={onClearAnnotations}
        onCancelPending={onCancelPending}
        onCopyGrabContext={onCopyGrabContext}
        onCopyGrabScreenshot={onCopyGrabScreenshot}
        onAttachGrabToAgent={onAttachGrabToAgent}
        onSendToAgent={onSendAnnotationsToAgent}
        onDisarm={onDisarmGrab}
      />

      {loadFailure ? (
        <div
          role="alert"
          data-testid="browser-load-failure-banner"
          className="bp-load-failure-banner"
        >
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            <AlertTriangle size={15} style={{ color: "var(--warn-text)", flex: "none" }} />
            <span className="truncate">{describeBrowserLoadFailure(loadFailure.info)}</span>
          </div>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flex: "none" }}>
            <PocketButton size="sm" variant="soft" onClick={onRetryLoad}>
              立即重试
            </PocketButton>
            <PocketIconButton size="sm" aria-label="忽略提示" onClick={onDismissLoadFailure}>
              <X size={12} />
            </PocketIconButton>
          </div>
        </div>
      ) : null}

      {markupOpen ? (
        markupImageSrc ? (
          <BrowserMarkupOverlay
            imageSrc={markupImageSrc}
            initialWidth={Math.max(320, Math.round(stageRect?.width || 960))}
            initialHeight={Math.max(240, Math.round(stageRect?.height || 540))}
            confirmLabel="发送给 Agent"
            onConfirm={onConfirmMarkup}
            onClose={onCloseMarkup}
          />
        ) : (
          <div
            role="region"
            aria-label="截图画板标注"
            data-testid={markupCaptureError ? "browser-markup-error" : "browser-markup-loading"}
            className="bp-markup-fallback"
          >
            <div className="aib-empty-card">
              <div className="aib-empty-head">
                <span className="aib-empty-icon">
                  {markupCaptureError ? <AlertTriangle size={18} /> : <Camera size={18} />}
                </span>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 700, fontSize: fs(13.5) }}>
                    {markupCaptureError ? "无法截取当前页面画面" : "正在截取当前页面画面…"}
                  </div>
                  <div style={{ fontSize: fs(12), color: "var(--muted)", marginTop: 2 }}>
                    {markupCaptureError ??
                      "截取完成后即可使用画笔、箭头、矩形、文字等工具标注并发送给 Agent。"}
                  </div>
                </div>
              </div>
              <div className="aib-empty-presets">
                {markupCaptureError ? (
                  <PocketButton
                    size="sm"
                    variant="primary"
                    disabled={markupCapturing}
                    onClick={onRetryMarkupCapture}
                  >
                    <RefreshCw size={12} className={markupCapturing ? "pk-spin" : undefined} />
                    <span>重新截取</span>
                  </PocketButton>
                ) : null}
                <PocketButton size="sm" variant="ghost" onClick={onCloseMarkup}>
                  <X size={12} />
                  <span>取消</span>
                </PocketButton>
              </div>
            </div>
          </div>
        )
      ) : null}

      <BrowserHistoryPopover
        open={historyOpen}
        anchorPos={historyPos}
        historyState={historyState}
        onNavigate={onHistoryNavigate}
        onRemoveEntry={onHistoryRemove}
        onUndoRemove={onHistoryUndo}
        onClearRange={onHistoryClearRange}
        onClose={onHistoryClose}
      />
    </>
  );
}

/**
 * Docked bottom strip rendered as a flex sibling outside `hostRef` on native WKWebView
 * so `ResizeObserver` shrinks the native view cleanly while keeping live 60fps hover
 * highlights and numbered guest pins fully visible.
 */
export function BrowserParityAnnotationDock({
  grabState,
  annotations,
  trayExpanded,
  onToggleTray,
  onDisarmGrab,
  onSendAnnotations,
}: {
  grabState: GrabModeState;
  annotations: readonly BrowserAnnotation[];
  trayExpanded: boolean;
  onToggleTray: () => void;
  onDisarmGrab: () => void;
  onSendAnnotations: (markdown: string, deliveredIds: string[]) => Promise<boolean> | boolean;
}) {
  const isArmed = grabState.status === "armed";
  if (!isArmed && annotations.length === 0) return null;

  return (
    <div className="web-docked-annotation-strip" data-testid="web-docked-annotation-strip">
      <div className="web-docked-annotation-copy">
        {isArmed ? (
          <>
            {grabState.intent === "annotate" ? (
              <MessageSquarePlus size={14} style={{ color: "var(--primary)", flex: "none" }} />
            ) : (
              <Crosshair size={14} style={{ color: "var(--primary)", flex: "none" }} />
            )}
            <span className="truncate">
              {grabState.intent === "annotate"
                ? "批注模式已开启：直接点击网页元素放置编号针脚 · Esc 退出"
                : "元素抓取已开启：悬停并点击网页元素获取上下文 · 右键更多 · Esc 退出"}
            </span>
          </>
        ) : (
          <>
            <MessageSquarePlus size={14} style={{ color: "var(--primary)", flex: "none" }} />
            <span className="truncate">
              当前页面有 <strong className="mono">{annotations.length}</strong> 条设计批注（点击页面编号针脚可编辑）
            </span>
          </>
        )}
      </div>

      <div className="web-docked-annotation-actions">
        {annotations.length > 0 ? (
          <>
            <PocketButton size="sm" variant="ghost" onClick={onToggleTray}>
              <span className="mono">{annotations.length}</span>
              <span>条批注</span>
              {trayExpanded ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
            </PocketButton>
            <PocketButton
              size="sm"
              variant="primary"
              onClick={() => {
                const md = formatAnnotationsMarkdown(annotations, { includeDiagnostics: false });
                void onSendAnnotations(
                  md,
                  annotations.map((a) => a.id),
                );
              }}
            >
              <Send size={12} />
              <span>发送给 Agent</span>
            </PocketButton>
          </>
        ) : null}
        {isArmed ? (
          <PocketIconButton size="sm" aria-label="退出选取模式" onClick={onDisarmGrab}>
            <X size={13} />
          </PocketIconButton>
        ) : null}
      </div>
    </div>
  );
}
