import { useEffect, useRef, useState } from "react";
import { Code2, ExternalLink, ShieldCheck } from "lucide-react";
import { logger } from "../lib/log";
import { native } from "../lib/native";
import { overlayStore } from "./PocketUI";

export interface IsolatedHtmlNativeAdapter {
  browserOpen: (id: string, url: string, bounds: { x: number; y: number; width: number; height: number }) => Promise<void>;
  browserNavigate: (id: string, opts: { url: string }) => Promise<void>;
  browserSetBounds: (id: string, bounds: { x: number; y: number; width: number; height: number }) => Promise<void>;
  browserSetVisible: (id: string, visible: boolean) => Promise<void>;
  browserClose: (id: string) => Promise<void>;
}

const DEFAULT_NATIVE_ADAPTER: IsolatedHtmlNativeAdapter = {
  browserOpen: (id, url, bounds) => native.browserOpen(id, url, bounds),
  browserNavigate: (id, opts) => native.browserNavigate(id, opts),
  browserSetBounds: (id, bounds) => native.browserSetBounds(id, bounds),
  browserSetVisible: (id, visible) => native.browserSetVisible(id, visible),
  browserClose: (id) => native.browserClose(id),
};

/** Pure visibility predicate ensuring native child WebViews NEVER occlude modals, popovers, background tabs, or hidden windows. */
export function resolveIsolatedHtmlVisibility(opts: {
  active: boolean;
  hidden: boolean;
  overlaysOpen: number;
}): boolean {
  return Boolean(opts.active && !opts.hidden && opts.overlaysOpen === 0);
}

function formatCompactSize(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export interface IsolatedHtmlPreviewStageProps {
  surfaceId: string;
  url: string;
  title: string;
  byteSize: number | null;
  active: boolean;
  hidden: boolean;
  onViewSource: () => void;
  onOpenExternal?: () => void;
  /** Optional adapter override for deterministic browser/unit tests. */
  nativeAdapter?: IsolatedHtmlNativeAdapter;
}

/**
 * In-place process-isolated native child WebView stage for heavy HTML files (> 2 MiB).
 * Mounts directly inside the FileViewer preview pane with zero blocking card, zero extra clicks,
 * zero duplicate browser tabs, zero Chrome cookie sync, strict overlay/tab visibility hiding,
 * and deterministic single-close destruction on unmount.
 */
export function IsolatedHtmlPreviewStage({
  surfaceId,
  url,
  title,
  byteSize,
  active,
  hidden,
  onViewSource,
  onOpenExternal,
  nativeAdapter = DEFAULT_NATIVE_ADAPTER,
}: IsolatedHtmlPreviewStageProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const openedRef = useRef(false);
  const lastUrlRef = useRef(url);
  const activeRef = useRef(active);
  activeRef.current = active;
  const overlaysOpen = overlayStore.use((s) => s.open);
  const shouldShow = resolveIsolatedHtmlVisibility({ active, hidden, overlaysOpen });
  const shouldShowRef = useRef(shouldShow);
  shouldShowRef.current = shouldShow;
  const [mountError, setMountError] = useState<string | null>(null);

  // Mount / resize / navigate native child WKWebView strictly within the stage container bounds.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    let alive = true;
    let rafId = 0;

    const computeBounds = () => {
      const r = el.getBoundingClientRect();
      return {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
      };
    };

    const syncBoundsAndOpen = () => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        if (!alive) return;
        const bounds = computeBounds();
        if (bounds.width < 64 || bounds.height < 64) return;
        if (!openedRef.current) {
          if (!activeRef.current) return;
          openedRef.current = true;
          lastUrlRef.current = url;
          void nativeAdapter
            .browserOpen(surfaceId, url, bounds)
            .then(() => {
              if (!alive) {
                void nativeAdapter.browserClose(surfaceId);
                return;
              }
              void nativeAdapter.browserSetVisible(surfaceId, shouldShowRef.current);
            })
            .catch((err: unknown) => {
              if (!alive) return;
              openedRef.current = false;
              const msg = err instanceof Error ? err.message : String(err);
              logger.warn("files", "htmlPreview.isolated.open.failed", { surfaceId, error: msg });
              setMountError(msg || "独立进程预览初始化失败");
            });
          return;
        }
        void nativeAdapter.browserSetBounds(surfaceId, bounds);
        if (lastUrlRef.current !== url) {
          lastUrlRef.current = url;
          void nativeAdapter.browserNavigate(surfaceId, { url });
        }
      });
    };

    syncBoundsAndOpen();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncBoundsAndOpen) : null;
    ro?.observe(el);
    window.addEventListener("resize", syncBoundsAndOpen);
    return () => {
      alive = false;
      ro?.disconnect();
      window.removeEventListener("resize", syncBoundsAndOpen);
      cancelAnimationFrame(rafId);
    };
  }, [nativeAdapter, surfaceId, url]);

  // Immediately hide child WKWebView when tab deactivates, window hides, or any modal/menu/drawer opens.
  useEffect(() => {
    if (!openedRef.current) return;
    void nativeAdapter.browserSetVisible(surfaceId, shouldShow);
  }, [nativeAdapter, shouldShow, surfaceId]);

  // Single-close deterministic cleanup: unmounting (closing file tab or switching to Source/Edit) destroys the child WebView immediately.
  useEffect(() => {
    return () => {
      if (openedRef.current) {
        openedRef.current = false;
        void nativeAdapter.browserSetVisible(surfaceId, false);
        void nativeAdapter.browserClose(surfaceId);
      }
    };
  }, [nativeAdapter, surfaceId]);

  const sizeLabel = formatCompactSize(byteSize);

  return (
    <div
      className="viewer-isolated-html"
      data-testid="html-isolated-in-place-preview"
      data-surface-id={surfaceId}
      data-visible={shouldShow ? "1" : "0"}
      aria-label={`独立进程安全预览 ${title}`}
    >
      <div className="viewer-isolated-html-bar">
        <span className="viewer-isolated-html-badge" data-testid="html-isolated-preview-badge">
          <ShieldCheck size={12} aria-hidden="true" />
          <span>独立进程安全预览</span>
          {sizeLabel ? <span className="mono">· {sizeLabel}</span> : null}
        </span>
        <div className="viewer-isolated-html-actions">
          <button
            type="button"
            className="file-head-btn"
            data-testid="html-isolated-view-source-btn"
            onClick={onViewSource}
          >
            <Code2 size={12} aria-hidden="true" />
            <span>查看源码</span>
          </button>
          {onOpenExternal ? (
            <button
              type="button"
              className="file-head-btn"
              data-testid="html-isolated-open-system-btn"
              onClick={onOpenExternal}
            >
              <ExternalLink size={12} aria-hidden="true" />
              <span>系统打开</span>
            </button>
          ) : null}
        </div>
      </div>
      <div ref={stageRef} className="viewer-isolated-html-stage">
        {mountError ? (
          <div className="viewer-isolated-html-note" role="alert">
            独立进程预览启动失败（{mountError}），可切换「查看源码」或使用系统默认浏览器打开。
          </div>
        ) : !shouldShow ? (
          <div className="viewer-isolated-html-note">预览已暂停，关闭弹层或返回当前标签后自动恢复</div>
        ) : null}
      </div>
    </div>
  );
}
