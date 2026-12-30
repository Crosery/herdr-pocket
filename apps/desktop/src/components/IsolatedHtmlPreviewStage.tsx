import { useContext, useEffect, useRef, useState } from "react";
import { Code2, ExternalLink, ShieldCheck } from "lucide-react";
import { buildFilePreviewErrorData, buildFilePreviewStageData, createFileTraceId } from "@herdr-pocket/protocol";
import { logger } from "../lib/log";
import { native } from "../lib/native";
import { ModalOverlayDepthContext, overlayStore } from "./PocketUI";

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
  resolveIsolatedHtmlVisibility,
} from "../lib/isolatedHtmlSurfaceId";

export {
  BROWSER_SURFACE_ID_MAX_LEN,
  BROWSER_SURFACE_ID_RE,
  formatIsolatedHtmlSurfaceId,
  isValidBrowserSurfaceId,
  normalizeBrowserSurfaceId,
  resolveIsolatedHtmlVisibility,
};

export interface IsolatedHtmlBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Full coordinate signature cached in `lastSentBoundsRef`.
 * Includes `viewportHeight` and `dpr` because on macOS AppKit `appkit_y = parent_h - y - height`:
 * a vertical window resize or cross-display DPI move shifts native coordinates even when the stage's
 * CSS `{ x, y, width, height }` stays identical.
 */
export interface IsolatedHtmlBoundsSyncKey extends IsolatedHtmlBounds {
  viewportHeight: number;
  dpr: number;
}

/** Minimum visible stage edge (CSS px) before attaching or syncing a native child WebView surface. */
export const ISOLATED_HTML_MIN_STAGE_PX = 64;

/** Strict coordinate equality check preventing redundant `browserSetBounds` IPC calls while catching window-height/DPI shifts. */
export function areIsolatedHtmlBoundsEqual(
  a: (IsolatedHtmlBounds & { viewportHeight?: number; dpr?: number }) | null,
  b: (IsolatedHtmlBounds & { viewportHeight?: number; dpr?: number }) | null,
): boolean {
  if (!a || !b) return false;
  return (
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.height === b.height &&
    a.viewportHeight === b.viewportHeight &&
    a.dpr === b.dpr
  );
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
  onReady?: () => void;
  onError?: (err: unknown) => void;
  /** Optional adapter override for deterministic browser/unit tests. */
  nativeAdapter?: IsolatedHtmlNativeAdapter;
}

/**
 * In-place process-isolated native child WebView stage for HTML previews on Desktop.
 * Mounts directly inside the FileViewer preview pane with zero blocking card, zero extra clicks,
 * zero duplicate browser tabs, zero Chrome cookie sync, strict overlay/tab visibility hiding,
 * rounded-bounds IPC deduplication, and deterministic single-close destruction on unmount.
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
  onReady,
  onError,
  nativeAdapter = DEFAULT_NATIVE_ADAPTER,
}: IsolatedHtmlPreviewStageProps) {
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const byteSizeRef = useRef(byteSize);
  byteSizeRef.current = byteSize;
  const effectiveSurfaceId = normalizeBrowserSurfaceId(surfaceId);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const phaseRef = useRef<"idle" | "opening" | "open" | "closed">("idle");
  const closedOnceRef = useRef(false);
  const lastSentBoundsRef = useRef<IsolatedHtmlBoundsSyncKey | null>(null);
  const latestUrlRef = useRef(url);
  latestUrlRef.current = url;
  const openedUrlRef = useRef<string | null>(null);
  const baseOverlayDepth = useContext(ModalOverlayDepthContext);
  const overlaysOpen = overlayStore.use((s) => s.open);
  const shouldShow = resolveIsolatedHtmlVisibility({
    active,
    hidden,
    overlaysOpen,
    baseOverlayDepth,
  });
  const shouldShowRef = useRef(shouldShow);
  shouldShowRef.current = shouldShow;
  const prevShouldShowRef = useRef(shouldShow);
  const syncBoundsRef = useRef<(() => void) | null>(null);
  const [mountError, setMountError] = useState<string | null>(null);

  // Mount / resize native child WebView strictly within the stage container bounds.
  // Decoupled from `url` so URL updates during in-flight `browserOpen` navigate instead of self-closing.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    phaseRef.current = "idle";
    closedOnceRef.current = false;
    lastSentBoundsRef.current = null;
    openedUrlRef.current = null;
    setMountError(null);
    let rafId = 0;

    const closeSurfaceOnce = () => {
      if (closedOnceRef.current) return;
      closedOnceRef.current = true;
      lastSentBoundsRef.current = null;
      void nativeAdapter.browserSetVisible(effectiveSurfaceId, false);
      void nativeAdapter.browserClose(effectiveSurfaceId);
    };

    const computeBounds = (): IsolatedHtmlBounds => {
      const r = el.getBoundingClientRect();
      return {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
      };
    };

    const buildBoundsSyncKey = (bounds: IsolatedHtmlBounds): IsolatedHtmlBoundsSyncKey => ({
      ...bounds,
      viewportHeight: Math.round(window.innerHeight),
      dpr: Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1,
    });

    const sendBoundsIfChanged = (bounds: IsolatedHtmlBounds) => {
      if (bounds.width < ISOLATED_HTML_MIN_STAGE_PX || bounds.height < ISOLATED_HTML_MIN_STAGE_PX) {
        return;
      }
      const nextKey = buildBoundsSyncKey(bounds);
      if (areIsolatedHtmlBoundsEqual(lastSentBoundsRef.current, nextKey)) {
        return;
      }
      lastSentBoundsRef.current = nextKey;
      void nativeAdapter.browserSetBounds(effectiveSurfaceId, bounds);
    };

    const syncBoundsAndOpen = () => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        if (phaseRef.current === "closed") return;
        const bounds = computeBounds();
        if (bounds.width < ISOLATED_HTML_MIN_STAGE_PX || bounds.height < ISOLATED_HTML_MIN_STAGE_PX) return;
        if (phaseRef.current === "idle") {
          // Strictly gate initial mount on `shouldShow` so overlays/modals or inactive tabs are never occluded.
          if (!shouldShowRef.current) return;
          phaseRef.current = "opening";
          lastSentBoundsRef.current = null;
          const openUrl = latestUrlRef.current;
          const openStartedAt = Date.now();
          const openTraceId = createFileTraceId("pv");
          void nativeAdapter
            .browserOpen(effectiveSurfaceId, openUrl, bounds)
            .then(() => {
              if (phaseRef.current === "closed") {
                closeSurfaceOnce();
                return;
              }
              phaseRef.current = "open";
              openedUrlRef.current = openUrl;
              logger.info(
                "files.preview.stage",
                "isolated html native surface ready",
                buildFilePreviewStageData({
                  traceId: openTraceId,
                  ext: "html",
                  stage: "render",
                  route: "local-ipc",
                  ms: Date.now() - openStartedAt,
                  bytes: byteSizeRef.current,
                }),
              );
              onReadyRef.current?.();
              if (!shouldShowRef.current) {
                lastSentBoundsRef.current = null;
                void nativeAdapter.browserSetVisible(effectiveSurfaceId, false);
              } else {
                const liveBounds = computeBounds();
                sendBoundsIfChanged(liveBounds);
                void nativeAdapter.browserSetVisible(effectiveSurfaceId, true);
              }
              // Apply any URL update that arrived while `browserOpen` was in flight.
              if (latestUrlRef.current !== openUrl) {
                openedUrlRef.current = latestUrlRef.current;
                void nativeAdapter.browserNavigate(effectiveSurfaceId, { url: latestUrlRef.current });
              }
            })
            .catch((err: unknown) => {
              if (phaseRef.current === "closed") return;
              phaseRef.current = "idle";
              lastSentBoundsRef.current = null;
              const msg = err instanceof Error ? err.message : String(err);
              logger.error(
                "files.preview.error",
                "isolated html native surface failed",
                buildFilePreviewErrorData({
                  traceId: openTraceId,
                  ext: "html",
                  route: "local-ipc",
                  stage: "render",
                  ms: Date.now() - openStartedAt,
                  error: err,
                  fallbackExhausted: false,
                  bytes: byteSizeRef.current,
                }),
              );
              onErrorRef.current?.(err);
              setMountError(msg || "独立进程预览初始化失败");
            });
          return;
        }
        if (phaseRef.current === "open") {
          sendBoundsIfChanged(bounds);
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
      lastSentBoundsRef.current = null;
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
      void nativeAdapter.browserNavigate(effectiveSurfaceId, { url }).catch(() => {
        if (phaseRef.current !== "closed") {
          phaseRef.current = "idle";
          syncBoundsRef.current?.();
        }
      });
    }
  }, [effectiveSurfaceId, nativeAdapter, url]);

  // Reset phase cleanly if the native panel pool hibernated this isolated preview in the background.
  useEffect(() => {
    if (nativeAdapter !== DEFAULT_NATIVE_ADAPTER) return;
    return native.onBrowserEvent((ev) => {
      if (ev.id !== effectiveSurfaceId || ev.kind !== "hibernated") return;
      if (phaseRef.current === "closed") return;
      phaseRef.current = "idle";
      lastSentBoundsRef.current = null;
      if (shouldShowRef.current) syncBoundsRef.current?.();
    });
  }, [effectiveSurfaceId, nativeAdapter]);

  // Immediately hide child WebView when tab deactivates, window hides, or any modal/menu/drawer opens,
  // reset bounds cache cleanly across hide->show, and mount on demand the moment `shouldShow` transitions to `true`.
  useEffect(() => {
    const prevShow = prevShouldShowRef.current;
    prevShouldShowRef.current = shouldShow;
    if (phaseRef.current === "open") {
      if (!shouldShow) {
        lastSentBoundsRef.current = null;
        void nativeAdapter.browserSetVisible(effectiveSurfaceId, false);
      } else {
        void nativeAdapter.browserSetVisible(effectiveSurfaceId, true);
        if (!prevShow) {
          lastSentBoundsRef.current = null;
          syncBoundsRef.current?.();
        }
      }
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
          <div className="viewer-isolated-html-note" role="alert" data-testid="html-isolated-error-alert">
            <span>独立进程预览启动失败（{mountError}），可重试、切换「查看源码」或使用系统默认浏览器打开。</span>
            <button
              type="button"
              className="file-head-btn"
              data-testid="html-isolated-retry-btn"
              onClick={() => {
                setMountError(null);
                phaseRef.current = "idle";
                lastSentBoundsRef.current = null;
                syncBoundsRef.current?.();
              }}
            >
              <span>重试预览</span>
            </button>
          </div>
        ) : !shouldShow ? (
          <div className="viewer-isolated-html-note">预览已暂停，关闭弹层或返回当前标签后自动恢复</div>
        ) : null}
      </div>
    </div>
  );
}
