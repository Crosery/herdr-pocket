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

import {
  BROWSER_SURFACE_ID_MAX_LEN,
  BROWSER_SURFACE_ID_RE,
  formatIsolatedHtmlSurfaceId,
  isValidBrowserSurfaceId,
  normalizeBrowserSurfaceId,
} from "../lib/isolatedHtmlSurfaceId";

export {
  BROWSER_SURFACE_ID_MAX_LEN,
  BROWSER_SURFACE_ID_RE,
  formatIsolatedHtmlSurfaceId,
  isValidBrowserSurfaceId,
  normalizeBrowserSurfaceId,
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
  const effectiveSurfaceId = normalizeBrowserSurfaceId(surfaceId);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const phaseRef = useRef<"idle" | "opening" | "open" | "closed">("idle");
  const closedOnceRef = useRef(false);
  const latestUrlRef = useRef(url);
  latestUrlRef.current = url;
  const openedUrlRef = useRef<string | null>(null);
  const overlaysOpen = overlayStore.use((s) => s.open);
  const shouldShow = resolveIsolatedHtmlVisibility({ active, hidden, overlaysOpen });
  const shouldShowRef = useRef(shouldShow);
  shouldShowRef.current = shouldShow;
  const syncBoundsRef = useRef<(() => void) | null>(null);
  const [mountError, setMountError] = useState<string | null>(null);

  // Mount / resize native child WKWebView strictly within the stage container bounds.
  // Decoupled from `url` so URL updates during in-flight `browserOpen` navigate instead of self-closing.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    phaseRef.current = "idle";
    closedOnceRef.current = false;
    openedUrlRef.current = null;
    setMountError(null);
    let rafId = 0;

    const closeSurfaceOnce = () => {
      if (closedOnceRef.current) return;
      closedOnceRef.current = true;
      void nativeAdapter.browserSetVisible(effectiveSurfaceId, false);
      void nativeAdapter.browserClose(effectiveSurfaceId);
    };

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
        if (phaseRef.current === "closed") return;
        const bounds = computeBounds();
        if (bounds.width < 64 || bounds.height < 64) return;
        if (phaseRef.current === "idle") {
          // Strictly gate initial mount on `shouldShow` so overlays/modals or inactive tabs are never occluded.
          if (!shouldShowRef.current) return;
          phaseRef.current = "opening";
          const openUrl = latestUrlRef.current;
          void nativeAdapter
            .browserOpen(effectiveSurfaceId, openUrl, bounds)
            .then(() => {
              if (phaseRef.current === "closed") {
                closeSurfaceOnce();
                return;
              }
              phaseRef.current = "open";
              openedUrlRef.current = openUrl;
              const liveBounds = computeBounds();
              if (liveBounds.width >= 64 && liveBounds.height >= 64) {
                void nativeAdapter.browserSetBounds(effectiveSurfaceId, liveBounds);
              }
              void nativeAdapter.browserSetVisible(effectiveSurfaceId, shouldShowRef.current);
              // Apply any URL update that arrived while `browserOpen` was in flight.
              if (latestUrlRef.current !== openUrl) {
                openedUrlRef.current = latestUrlRef.current;
                void nativeAdapter.browserNavigate(effectiveSurfaceId, { url: latestUrlRef.current });
              }
            })
            .catch((err: unknown) => {
              if (phaseRef.current === "closed") return;
              phaseRef.current = "idle";
              const msg = err instanceof Error ? err.message : String(err);
              logger.warn("files", "htmlPreview.isolated.open.failed", {
                surfaceId: effectiveSurfaceId,
                error: msg,
              });
              setMountError(msg || "独立进程预览初始化失败");
            });
          return;
        }
        if (phaseRef.current === "open") {
          void nativeAdapter.browserSetBounds(effectiveSurfaceId, bounds);
        }
      });
    };

    syncBoundsRef.current = syncBoundsAndOpen;
    syncBoundsAndOpen();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncBoundsAndOpen) : null;
    ro?.observe(el);
    window.addEventListener("resize", syncBoundsAndOpen);
    return () => {
      const prevPhase = phaseRef.current;
      phaseRef.current = "closed";
      syncBoundsRef.current = null;
      ro?.disconnect();
      window.removeEventListener("resize", syncBoundsAndOpen);
      cancelAnimationFrame(rafId);
      // Single-close deterministic cleanup: if already open, close once now; if opening, `.then()` will close once.
      if (prevPhase === "open") {
        closeSurfaceOnce();
      }
    };
  }, [effectiveSurfaceId, nativeAdapter]);

  // Dedicated URL navigation effect: navigates an already-open WebView without tearing down or racing `browserOpen`.
  useEffect(() => {
    latestUrlRef.current = url;
    if (phaseRef.current === "open" && openedUrlRef.current !== url) {
      openedUrlRef.current = url;
      void nativeAdapter.browserNavigate(effectiveSurfaceId, { url });
    }
  }, [effectiveSurfaceId, nativeAdapter, url]);

  // Immediately hide child WKWebView when tab deactivates, window hides, or any modal/menu/drawer opens,
  // and mount on demand the moment `shouldShow` transitions to `true`.
  useEffect(() => {
    if (phaseRef.current === "open") {
      void nativeAdapter.browserSetVisible(effectiveSurfaceId, shouldShow);
    } else if (phaseRef.current === "idle" && shouldShow) {
      syncBoundsRef.current?.();
    }
  }, [effectiveSurfaceId, nativeAdapter, shouldShow]);

  const sizeLabel = formatCompactSize(byteSize);

  return (
    <div
      className="viewer-isolated-html"
      data-testid="html-isolated-in-place-preview"
      data-surface-id={effectiveSurfaceId}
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
