import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Crosshair, Lock, RotateCcw, Unlock } from "lucide-react";
import type { PortalFramePayload, PortalInputAction, PortalItem, PortalViewerLogEntry } from "@herdr-pocket/protocol";
import { PORTAL_PULSE_INTERVAL_MS } from "@herdr-pocket/protocol";
import { PortalFreezeWatch, PortalInputWatch, type FreezeBannerState } from "../lib/portalFreezeWatch";
import {
  trackBrowserBlankStage,
  trackBrowserCursorState,
  trackBrowserFrameCadence,
  trackBrowserStageGeometry,
} from "../lib/browserDiagTelemetry";
import {
  PortalCrispRenderer,
  PortalWebCodecsDecoder,
  WEBCODECS_STALL_QUEUE_MS,
  captureCanvasHandoffSnapshot,
  createStreamMeter,
  decodePortalJpeg,
  portalSessionLifecycleGuard,
  portalSnapshotHandoff,
  type PortalDrawableSource,
} from "../lib/portalFramePipeline";
import { displayRefreshRateStore } from "../lib/displayRefreshRate";
import { createStageWheelQueue, wheelPixels } from "../lib/browserUx";
import { localHostIdStore } from "../lib/fonts";
import {
  capturePortalFrameOnce,
  portalStore,
  resolvePortalTransport,
  resubscribePortalFrameStreams,
  selectPortalFrame,
  stepTrackpadCursor,
  subscribePortalFrameDirect,
  subscribePortalPulseDirect,
} from "../lib/portalClient";
import { getDirectLink } from "../lib/relay";
import {
  PORTAL_FIRST_FRAME_VIDEO_FALLBACK_MS,
  PORTAL_VIDEO_FALLBACK_REASSERT_MS,
  classifyIncomingPortalFrame,
  clearPortalCanvasSurface,
  evaluatePortalUserInputGate,
  isUserRemoteInputAction,
  makePortalSurfaceIdentity,
  measureUntransformedStageSize,
  portalStageObserverArbiter,
  resolveFreezeNoticeLayoutMode,
  savePortalCanvasHandoff,
  snapshotVideoFrameToCanvas,
  summarizeStageFrameCadence,
} from "../lib/portalStageResilience";
export { measureUntransformedStageSize };
import {
  clampPortalPan, computeAnchoredPortalZoom, computePointerMoveDeadzone, computePortalFrameRect,
  computeWheelPinchNextZoom, extractDrawableSourceDims, resolvePortalFrameLayoutDims,
  resolvePortalStageCursorStyle, resolveRenderedContentDims, resolveStagePointerMetrics,
  shouldShowPortalOverlayCursor, stagePointToGuestPoint, stepRelativePointerLockCursor,
  type ContainedFrameRect,
} from "../lib/portalStageCoords";
import { usePortalPointerLock } from "../lib/usePortalPointerLock";
import { PortalFreezeNotice } from "./PortalFreezeNotice";
import { PocketButton } from "./PocketUI";

export type RemoteControlMode = "pointer" | "trackpad" | "view";

export interface StageStreamMetrics {
  fps: number;
  kbps: number;
}

/** Custom window event dispatched after floating PiP FLIP / restore animations settle to re-verify layout geometry. */
export const PORTAL_STAGE_RECHECK_EVENT = "pocket:portal-stage-recheck";
/** Debounce before forwarding local stage viewport resize to hostd (fast loopback path). */
export const LOCAL_VIEWPORT_SYNC_DEBOUNCE_MS = 40;
/** Debounce before forwarding remote stage viewport resize to hostd (WAN / relay path). */
export const REMOTE_VIEWPORT_SYNC_DEBOUNCE_MS = 140;

export function PortalRemoteStage({
  item,
  frame,
  controlMode,
  showRemoteCursor,
  hasExternalGhostPointer = false,
  agentCursorActive,
  remoteCursorStyle,
  zoom,
  pan,
  onPanChange,
  onZoomChange,
  latchedMods,
  onConsumeLatchedMods,
  onSendInput,
  onMetricsChange,
  onViewportChange,
  onStagePointerHover,
  renderStageOverlay,
  targetFps,
  pointerLockActive = false,
  onPointerLockChange,
  placeholder,
}: {
  item: PortalItem;
  frame?: PortalFramePayload;
  controlMode: RemoteControlMode;
  showRemoteCursor: boolean;
  /** Suppresses `.portal-remote-cursor` when an external `.aib-ghost-pointer` is rendered by parent. */
  hasExternalGhostPointer?: boolean;
  /** Explicit override indicating an Agent cursor is currently active on this stage. */
  agentCursorActive?: boolean;
  /** Live CSS cursor resolved from the remote page under the pointer (e.g. `pointer`, `text`, `grab`). */
  remoteCursorStyle?: string;
  zoom: number;
  pan: { x: number; y: number };
  onPanChange: (next: { x: number; y: number }) => void;
  onZoomChange: (next: number) => void;
  latchedMods: string[];
  onConsumeLatchedMods: () => void;
  onSendInput: (input: PortalInputAction) => Promise<unknown> | void;
  onMetricsChange?: (metrics: StageStreamMetrics) => void;
  onViewportChange?: (vp: { width: number; height: number; dpr: number }) => void;
  onStagePointerHover?: (pt: { guestX: number; guestY: number; inside: boolean } | null) => void;
  /** Optional stage-coordinate overlay (e.g. `<AiBrowserCursorOverlay />`) strictly pixel-locked to `stageFrameRect`. */
  renderStageOverlay?: (rect: ContainedFrameRect) => React.ReactNode;
  /** Optional target stream FPS (e.g. 15 for PiP) so frame cadence telemetry does not flag intentional low-FPS streams. */
  targetFps?: number;
  /** Optional relative Pointer Lock mode for drift-free remote desktop cursor control. */
  pointerLockActive?: boolean;
  onPointerLockChange?: (locked: boolean) => void;
  placeholder: React.ReactNode;
}) {
  const stageOuterRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [noticeBoxSize, setNoticeBoxSize] = useState({ width: 960, height: 540 });
  const imeInputRef = useRef<HTMLTextAreaElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [canvasEpoch, setCanvasEpoch] = useState(0);
  const [freezeBanner, setFreezeBanner] = useState<FreezeBannerState | null>(null);
  const freezeWatchRef = useRef<PortalFreezeWatch | null>(null);
  const inputWatchRef = useRef<PortalInputWatch | null>(null);
  const forceDirect2dRef = useRef(false);
  const rendererRef = useRef<PortalCrispRenderer | null>(null);
  const videoDecoderRef = useRef<PortalWebCodecsDecoder | null>(null);
  const devicePixelSizeRef = useRef<{ width?: number; height?: number }>({});
  const latestSourceRef = useRef<PortalDrawableSource | null>(null);
  const sourceRenderedRef = useRef(false);
  const latestVideoIncomingRef = useRef<PortalFramePayload | null>(null);
  const lastVideoFallbackReassertAtRef = useRef(0);
  const onSendInputRef = useRef(onSendInput);
  onSendInputRef.current = onSendInput;
  const hasSeenPulseRef = useRef(false);
  const lastTrackedInputRef = useRef<PortalInputAction | null>(null);
  const surfaceGateRef = useRef({ painted: false, rebuilding: false, streamError: false, captureStalled: false, identity: "" });
  const staleWindowFrameRef = useRef<PortalFramePayload | undefined>(undefined);
  surfaceGateRef.current.streamError = Boolean(item.streamError);
  const dispatchTrackedInput = useCallback((input: PortalInputAction) => {
    if (isUserRemoteInputAction(input) && !evaluatePortalUserInputGate({ hasPaintedCurrentSurface: surfaceGateRef.current.painted, rebuildingSurface: surfaceGateRef.current.rebuilding, hasStreamError: surfaceGateRef.current.streamError, captureStalled: surfaceGateRef.current.captureStalled }).allow) {
      return;
    }
    freezeWatchRef.current?.recordUserInput();
    lastTrackedInputRef.current = input;
    const seq = inputWatchRef.current?.recordInputDispatched() ?? 0;
    const res = onSendInputRef.current(input);
    if (seq > 0 && !hasSeenPulseRef.current) {
      void Promise.resolve(res).then(() => { if (!hasSeenPulseRef.current) inputWatchRef.current?.recordInputConfirmed(seq); }).catch(() => {});
    }
    return res;
  }, []);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const panRef = useRef(pan);
  panRef.current = pan;
  const liveFrameRef = useRef<PortalFramePayload | undefined>(frame);
  const [hasLiveFrame, setHasLiveFrame] = useState(Boolean(frame));
  const [frameCursorVisible, setFrameCursorVisible] = useState(Boolean(frame?.cursorVisible));
  const initialDims = resolvePortalFrameLayoutDims(frame, {
    width: item.logicalWidth ?? item.width,
    height: item.logicalHeight ?? item.height,
  });
  const [liveDims, setLiveDims] = useState<{ w: number; h: number }>({
    w: initialDims.width,
    h: initialDims.height,
  });
  const liveDimsRef = useRef<{ w: number; h: number }>({
    w: initialDims.width,
    h: initialDims.height,
  });
  const lastGeomDiagKeyRef = useRef("");
  const lastCursorDiagKeyRef = useRef("");
  const decodeSeqRef = useRef(0);
  const decodingInFlightRef = useRef(false);
  const pendingDecodeFrameRef = useRef<PortalFramePayload | null>(null);
  const [stageSize, setStageSize] = useState({ width: 960, height: 540 });
  const stageSizeRef = useRef(stageSize);
  const hasLiveFrameRef = useRef(hasLiveFrame);
  const frameCursorVisibleRef = useRef(frameCursorVisible);
  const [cursorNxNy, setCursorNxNy] = useState<{ nx: number; ny: number }>({ nx: 0.5, ny: 0.5 });
  const cursorPosRef = useRef<{ nx: number; ny: number }>({ nx: 0.5, ny: 0.5 });
  const [hovering, setHovering] = useState(false);
  const hoveringRef = useRef(false);
  const [insideContent, setInsideContent] = useState(true);
  const insideContentRef = useRef(true);
  const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [dragLocked, setDragLocked] = useState(false);
  const [ripple, setRipple] = useState<{ id: number; nx: number; ny: number; right: boolean } | null>(null);
  const itemIdRef = useRef(item.id);
  itemIdRef.current = item.id;
  const activePortalKeyRef = useRef(`${item.hostId}\u0000${item.id}`);
  const itemAiSpaceIdRef = useRef(item.aiBrowserSpaceId);
  itemAiSpaceIdRef.current = item.aiBrowserSpaceId;
  const blankStartedAtRef = useRef<number | null>(frame ? null : Date.now());
  const lastFrameArrivalAtRef = useRef<number>(0);
  const frameDeltasRef = useRef<number[]>([]);
  const lastCadenceReportAtRef = useRef<number>(Date.now());

  const dragBtnRef = useRef<"left" | "right" | "middle" | null>(null);
  const lastMoveSentAtRef = useRef(0);
  const lastMoveCoordRef = useRef<{ nx: number; ny: number } | null>(null);
  const pendingMoveRef = useRef<{ nx: number; ny: number; button: "left" | "right" | "middle"; action: "move" | "drag"; mods: string[] } | null>(null);
  const moveRafRef = useRef<number | null>(null);
  const [stageWheel] = useState(createStageWheelQueue);
  const composingRef = useRef(false);
  const lastPasteAtRef = useRef(0);
  const onViewportChangeRef = useRef(onViewportChange);
  onViewportChangeRef.current = onViewportChange;
  const targetFpsRef = useRef(targetFps);
  targetFpsRef.current = targetFps;

  // Trackpad touch/pointer state
  const pointersRef = useRef<Map<number, { x: number; y: number; downX: number; downY: number; downAt: number }>>(new Map());
  const tapHistoryRef = useRef<{ at: number; nx: number; ny: number }>({ at: 0, nx: 0.5, ny: 0.5 });
  const twoFingerRef = useRef<{ startDist: number; startZoom: number; prevMidX: number; prevMidY: number; moved: boolean } | null>(null);
  const tpDragActiveRef = useRef(false);
  const panDragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

  // Live sliding-window FPS / KB/s tracker
  const lastSeqRef = useRef<number>(-1);
  const onMetricsChangeRef = useRef(onMetricsChange);
  onMetricsChangeRef.current = onMetricsChange;
  const [meter] = useState(() => createStreamMeter(value => onMetricsChangeRef.current?.(value)));
  const metricsEnabled = Boolean(onMetricsChange);

  const imgW = liveDims.w || frame?.width || item.width || 1280;
  const imgH = liveDims.h || frame?.height || item.height || 820;
  const imgDimsRef = useRef({ w: imgW, h: imgH });
  imgDimsRef.current = { w: imgW, h: imgH };

  const ensureRenderer = useCallback((canvas: HTMLCanvasElement): PortalCrispRenderer => {
    if (!rendererRef.current) {
      rendererRef.current = new PortalCrispRenderer({
        preferDirect2d: forceDirect2dRef.current,
        onRequireCanvasRemount: () => {
          forceDirect2dRef.current = true;
          rendererRef.current?.dispose();
          rendererRef.current = null;
          setCanvasEpoch((e) => e + 1);
          void Promise.resolve(onSendInputRef.current({ type: "config", keyframe: true })).catch(() => {});
        },
      });
    }
    rendererRef.current.attach(canvas);
    return rendererRef.current;
  }, []);

  const drawCurrentFrame = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const src = latestSourceRef.current;
    // ResizeObserver owns layout. Decoding another frame must not force a layout pass.
    const { width: w, height: h } = stageSizeRef.current;
    const contentW = liveDimsRef.current.w || imgW, contentH = liveDimsRef.current.h || imgH;
    const dpr = typeof window !== "undefined" ? Math.min(3, window.devicePixelRatio || 1) : 1;
    const frameRect = computePortalFrameRect({ stageWidth: w, stageHeight: h, contentWidth: contentW, contentHeight: contentH, zoom, panX: pan.x, panY: pan.y });
    const pageBg = typeof window !== "undefined" && stageRef.current ? getComputedStyle(stageRef.current).backgroundColor : "";
    const layout = { stageWidth: w, stageHeight: h, dpr, devicePixelWidth: devicePixelSizeRef.current.width, devicePixelHeight: devicePixelSizeRef.current.height, frameRect, zoom, backgroundColor: pageBg };
    const renderer = ensureRenderer(canvas);
    if (src) {
      if (renderer.present(src, layout) && !sourceRenderedRef.current) { sourceRenderedRef.current = true; surfaceGateRef.current.painted = true; surfaceGateRef.current.rebuilding = false; surfaceGateRef.current.captureStalled = false; freezeWatchRef.current?.recordRenderedFrame(); }
    } else if (renderer.hasResidentFrame()) {
      renderer.redrawWithLayout(layout);
    }
  }, [ensureRenderer, hasLiveFrame, imgH, imgW, pan.x, pan.y, stageSize.height, stageSize.width, zoom, canvasEpoch]);

  const preserveCanvasBeforeRebuild = useCallback(() => {
    const outCanvas = canvasRef.current;
    if (!outCanvas || !hasLiveFrameRef.current || latestSourceRef.current) return;
    const snap =
      rendererRef.current?.captureHandoffSnapshot(activePortalKeyRef.current, liveDimsRef.current.w, liveDimsRef.current.h, lastSeqRef.current) ??
      captureCanvasHandoffSnapshot(activePortalKeyRef.current, outCanvas, liveDimsRef.current.w, liveDimsRef.current.h, lastSeqRef.current);
    if (snap && !(snap.surface instanceof Uint8ClampedArray)) {
      latestSourceRef.current = snap.surface;
      sourceRenderedRef.current = true;
    }
  }, []);

  const drawCurrentFrameRef = useRef(drawCurrentFrame);
  drawCurrentFrameRef.current = drawCurrentFrame;

  const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

  useIsoLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    let vpTimer: ReturnType<typeof setTimeout> | null = null;
    const updateSize = (entries?: ResizeObserverEntry[]) => {
      const entry = entries?.[0] as
        | (ResizeObserverEntry & {
            devicePixelContentBoxSize?: ReadonlyArray<{ inlineSize: number; blockSize: number }>;
          })
        | undefined;
      const dpBox = entry?.devicePixelContentBoxSize?.[0];
      if (dpBox && dpBox.inlineSize > 0 && dpBox.blockSize > 0) {
        devicePixelSizeRef.current = { width: dpBox.inlineSize, height: dpBox.blockSize };
      } else {
        devicePixelSizeRef.current = {};
      }
      const measured = measureUntransformedStageSize(el, entry);
      if (measured.width > 0 && measured.height > 0) {
        const { width: w, height: h } = measured;
        const changed = stageSizeRef.current.width !== w || stageSizeRef.current.height !== h;
        stageSizeRef.current = { width: w, height: h };
        setStageSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
        const outerEl = stageOuterRef.current;
        const outerW = outerEl && outerEl.clientWidth > 0 ? Math.round(outerEl.clientWidth) : w;
        const outerH = outerEl && outerEl.clientHeight > 0 ? Math.round(outerEl.clientHeight) : h;
        setNoticeBoxSize((prev) => (prev.width === outerW && prev.height === outerH ? prev : { width: outerW, height: outerH }));
        if (changed) drawCurrentFrameRef.current();
        if (onViewportChangeRef.current) {
          if (vpTimer) clearTimeout(vpTimer);
          const localId = localHostIdStore.get();
          const transport = resolvePortalTransport(item.hostId, localId, liveFrameRef.current);
          const isLocal = Boolean((localId && localId === item.hostId) || transport.kind === "local");
          vpTimer = setTimeout(() => {
            vpTimer = null;
            onViewportChangeRef.current?.({ width: outerW, height: outerH, dpr: window.devicePixelRatio || 1 });
          }, isLocal ? LOCAL_VIEWPORT_SYNC_DEBOUNCE_MS : REMOTE_VIEWPORT_SYNC_DEBOUNCE_MS);
        }
      }
    };
    const handleStageRecheck = () => {
      updateSize();
      drawCurrentFrameRef.current();
    };
    updateSize();
    window.addEventListener(PORTAL_STAGE_RECHECK_EVENT, handleStageRecheck);
    if (typeof ResizeObserver === "undefined") {
      return () => {
        window.removeEventListener(PORTAL_STAGE_RECHECK_EVENT, handleStageRecheck);
        if (vpTimer) clearTimeout(vpTimer);
      };
    }
    const ro = new ResizeObserver((entries) => updateSize(entries));
    try {
      ro.observe(el, { box: "device-pixel-content-box" });
    } catch {
      ro.observe(el);
    }
    // Moving a window to a different display can change DPR without resizing its CSS box.
    const watchDisplay = Boolean(onViewportChangeRef.current);
    const handleWindowResize = () => updateSize();
    if (watchDisplay) window.addEventListener("resize", handleWindowResize);
    return () => {
      window.removeEventListener(PORTAL_STAGE_RECHECK_EVENT, handleStageRecheck);
      if (watchDisplay) window.removeEventListener("resize", handleWindowResize);
      if (vpTimer) clearTimeout(vpTimer);
      ro.disconnect();
    };
  }, [item.hostId]);

  useIsoLayoutEffect(() => {
    drawCurrentFrame();
  }, [drawCurrentFrame]);

  // Keep pan bounded inside stage bounds across fullscreen toggles, resizes, and zoom-out.
  useEffect(() => {
    const clamped = clampPortalPan(panRef.current, {
      stageWidth: stageSize.width,
      stageHeight: stageSize.height,
      contentWidth: liveDimsRef.current.w || imgW,
      contentHeight: liveDimsRef.current.h || imgH,
      zoom,
    });
    if (Math.abs(clamped.x - panRef.current.x) > 0.5 || Math.abs(clamped.y - panRef.current.y) > 0.5) {
      onPanChange(clamped);
    }
  }, [imgH, imgW, onPanChange, stageSize.height, stageSize.width, zoom]);

  useEffect(() => {
    if (metricsEnabled) onMetricsChangeRef.current?.({ fps: 0, kbps: 0 });
    return meter.reset;
  }, [meter, metricsEnabled, item.hostId, item.id]);

  const controlModeRef = useRef(controlMode);
  controlModeRef.current = controlMode;
  const showRemoteCursorRef = useRef(showRemoteCursor);
  showRemoteCursorRef.current = showRemoteCursor;

  const decodeIncomingFrame = useCallback(
    (incoming: PortalFramePayload | undefined) => {
      if (!incoming) return;
      if (incoming.portalId && incoming.portalId !== itemIdRef.current) return;
      const classified = classifyIncomingPortalFrame({
        incoming,
        expectedPortalId: itemIdRef.current,
        lastSeq: lastSeqRef.current,
      });
      if (!classified.accept) return;
      const framePayload = classified.frame;
      liveFrameRef.current = framePayload;
      lastSeqRef.current = framePayload.seq;
      const nowMs = Date.now();
      if (lastFrameArrivalAtRef.current > 0) {
        const dt = nowMs - lastFrameArrivalAtRef.current;
        if (dt > 0 && dt < 2000) {
          frameDeltasRef.current.push(dt);
          if (frameDeltasRef.current.length > 240) frameDeltasRef.current.splice(0, frameDeltasRef.current.length - 240);
        }
      }
      lastFrameArrivalAtRef.current = nowMs;
      if (frameDeltasRef.current.length >= 15 && nowMs - lastCadenceReportAtRef.current >= 10_000) {
        trackBrowserFrameCadence({
          engine: itemAiSpaceIdRef.current ? "cdp" : "portal",
          ...summarizeStageFrameCadence(frameDeltasRef.current, displayRefreshRateStore.get().hz, targetFpsRef.current),
        });
        frameDeltasRef.current = [];
        lastCadenceReportAtRef.current = nowMs;
      }
      if (!hasLiveFrameRef.current) {
        hasLiveFrameRef.current = true;
        setHasLiveFrame(true);
      }

      if (onMetricsChangeRef.current) {
        const frameBytes =
          framePayload.byteLength ??
          framePayload.rawBytes?.byteLength ??
          Math.round((framePayload.data.length * 3) / 4);
        meter.record(frameBytes);
      }

      const nextCursorVisible = Boolean(framePayload.cursorVisible);
      if (frameCursorVisibleRef.current !== nextCursorVisible) {
        frameCursorVisibleRef.current = nextCursorVisible;
        setFrameCursorVisible(nextCursorVisible);
      }
      if (
        nextCursorVisible &&
        framePayload.cursorX !== undefined &&
        framePayload.cursorY !== undefined &&
        !hoveringRef.current &&
        (framePayload.cursorX !== cursorPosRef.current.nx || framePayload.cursorY !== cursorPosRef.current.ny)
      ) {
        cursorPosRef.current = { nx: framePayload.cursorX, ny: framePayload.cursorY };
        setCursorNxNy({ nx: framePayload.cursorX, ny: framePayload.cursorY });
      }

      if (classified.kind === "video") {
        latestVideoIncomingRef.current = framePayload;
        if (!videoDecoderRef.current) {
          videoDecoderRef.current = new PortalWebCodecsDecoder({
            onFrame: (vf, meta) => {
              const curIncoming = latestVideoIncomingRef.current;
              const resolvedDims = resolveRenderedContentDims({ frame: curIncoming, decoded: { width: meta.width, height: meta.height }, fallback: { width: imgDimsRef.current.w, height: imgDimsRef.current.h } });
              if (resolvedDims.width > 0 && resolvedDims.height > 0 && (liveDimsRef.current.w !== resolvedDims.width || liveDimsRef.current.h !== resolvedDims.height)) {
                liveDimsRef.current = { w: resolvedDims.width, h: resolvedDims.height };
                setLiveDims(liveDimsRef.current);
              }
              if (blankStartedAtRef.current !== null) {
                const blankMs = Date.now() - blankStartedAtRef.current;
                blankStartedAtRef.current = null;
                trackBrowserBlankStage({ engine: itemAiSpaceIdRef.current ? "cdp" : "portal", spaceId: itemAiSpaceIdRef.current, portalId: itemIdRef.current, blankMs, recovered: true });
              }
              const canvas = canvasRef.current;
              if (!canvas) {
                const snap = snapshotVideoFrameToCanvas(vf as unknown as CanvasImageSource, meta.width || resolvedDims.width, meta.height || resolvedDims.height);
                if (snap) {
                  const prev = latestSourceRef.current;
                  latestSourceRef.current = snap;
                  sourceRenderedRef.current = false;
                  if (prev && "close" in prev && typeof prev.close === "function") prev.close();
                }
                return;
              }
              const renderer = ensureRenderer(canvas);
              const { width: w, height: h } = stageSizeRef.current;
              const dpr = typeof window !== "undefined" ? Math.min(3, window.devicePixelRatio || 1) : 1;
              const liveZoom = zoomRef.current;
              const livePan = panRef.current;
              const pageBg = typeof window !== "undefined" && stageRef.current ? getComputedStyle(stageRef.current).backgroundColor : "";
              const frameRect = computePortalFrameRect({
                stageWidth: w,
                stageHeight: h,
                contentWidth: liveDimsRef.current.w || resolvedDims.width || imgDimsRef.current.w,
                contentHeight: liveDimsRef.current.h || resolvedDims.height || imgDimsRef.current.h,
                zoom: liveZoom,
                panX: livePan.x,
                panY: livePan.y,
              });
              // Present synchronously while `vf` is alive; PortalWebCodecsDecoder closes `vf` in `finally`.
              const presented = renderer.present(vf as unknown as VideoFrame, {
                stageWidth: w,
                stageHeight: h,
                dpr,
                devicePixelWidth: devicePixelSizeRef.current.width,
                devicePixelHeight: devicePixelSizeRef.current.height,
                frameRect,
                zoom: liveZoom,
                backgroundColor: pageBg,
              });
              if (presented) {
                const stale = latestSourceRef.current;
                if (stale) {
                  latestSourceRef.current = null;
                  if ("close" in stale && typeof stale.close === "function") stale.close();
                }
                surfaceGateRef.current.painted = true;
                surfaceGateRef.current.rebuilding = false;
                surfaceGateRef.current.captureStalled = false;
                freezeWatchRef.current?.recordRenderedFrame();
              }
            },
            onRequestKeyframe: () => {
              void Promise.resolve(onSendInputRef.current({ type: "config", keyframe: true })).catch(() => {});
            },
            onCodecDowngrade: (nextCodec) => {
              void Promise.resolve(onSendInputRef.current({ type: "config", videoCodecs: [nextCodec], keyframe: true })).catch(() => {});
            },
            onFallbackToImageStream: () => {
              lastVideoFallbackReassertAtRef.current = Date.now();
              void Promise.resolve(onSendInputRef.current({ type: "config", videoCodecs: [] })).catch(() => {});
              resubscribePortalFrameStreams(item.hostId, item.id, { disableVideoCodecs: true });
            },
          });
        }
        if (!videoDecoderRef.current.isAvailable()) {
          // Never feed video Annex-B bytes into image decoders (`createImageBitmap` / `<img>`).
          if (nowMs - lastVideoFallbackReassertAtRef.current >= PORTAL_VIDEO_FALLBACK_REASSERT_MS) {
            lastVideoFallbackReassertAtRef.current = nowMs;
            void Promise.resolve(onSendInputRef.current({ type: "config", videoCodecs: [] })).catch(() => {});
          }
          return;
        }
        const accepted = videoDecoderRef.current.decodeAnnexB({
          codec: classified.codec,
          seq: framePayload.seq,
          data: framePayload.rawBytes!,
          width: framePayload.width,
          height: framePayload.height,
          captureUs: framePayload.captureUs,
          keyframeHint: framePayload.keyframe,
        });
        if (accepted) freezeWatchRef.current?.recordPacketReceived();
        return;
      }

      freezeWatchRef.current?.recordPacketReceived();
      // Single-slot latest-frame-wins decode queue: never pile up overlapping createImageBitmap
      // tasks on WebKit decoder threads when frames arrive faster than decode time.
      if (decodingInFlightRef.current) {
        pendingDecodeFrameRef.current = framePayload;
        return;
      }

      const startDecode = (targetFrame: PortalFramePayload) => {
        const targetHasBinary = Boolean(targetFrame.rawBytes && targetFrame.rawBytes.byteLength > 0);
        const targetMime = targetFrame.mime || "image/jpeg";
        const seqToken = ++decodeSeqRef.current;
        decodingInFlightRef.current = true;

        const finishAndDrain = () => {
          // A retired decoder owns neither the new tab's slot nor its pending image.
          if (seqToken !== decodeSeqRef.current) return;
          decodingInFlightRef.current = false;
          const queued = pendingDecodeFrameRef.current;
          if (queued) {
            pendingDecodeFrameRef.current = null;
            if (!queued.portalId || queued.portalId === itemIdRef.current) {
              startDecode(queued);
            }
          }
        };

        const commitSource = (next: ImageBitmap | HTMLImageElement | VideoFrame) => {
          if (seqToken !== decodeSeqRef.current) {
            if ("close" in next && typeof next.close === "function") next.close();
            return;
          }
          if (typeof resolveRenderedContentDims === "function" && typeof extractDrawableSourceDims === "function") {
            const resolvedDims = resolveRenderedContentDims({ frame: targetFrame, decoded: extractDrawableSourceDims(next), fallback: { width: imgDimsRef.current.w, height: imgDimsRef.current.h } });
            if (resolvedDims.width > 0 && resolvedDims.height > 0 && (liveDimsRef.current.w !== resolvedDims.width || liveDimsRef.current.h !== resolvedDims.height)) {
              liveDimsRef.current = { w: resolvedDims.width, h: resolvedDims.height };
              setLiveDims(liveDimsRef.current);
            }
          }
          const prev = latestSourceRef.current;
          latestSourceRef.current = next;
          if (typeof sourceRenderedRef !== "undefined") sourceRenderedRef.current = false;
          if (prev && "close" in prev && typeof prev.close === "function") prev.close();
          if (blankStartedAtRef.current !== null) {
            const blankMs = Date.now() - blankStartedAtRef.current;
            blankStartedAtRef.current = null;
            trackBrowserBlankStage({
              engine: itemAiSpaceIdRef.current ? "cdp" : "portal",
              spaceId: itemAiSpaceIdRef.current,
              portalId: itemIdRef.current,
              blankMs,
              recovered: true,
            });
          }
          try {
            drawCurrentFrameRef.current();
          } finally {
            finishAndDrain();
          }
        };

        const loadViaImage = () => {
          if (seqToken !== decodeSeqRef.current) return;
          const img = new Image();
          let revokeUrl: string | null = null;
          img.onload = () => {
            if (revokeUrl) URL.revokeObjectURL(revokeUrl);
            commitSource(img);
          };
          img.onerror = () => {
            if (revokeUrl) URL.revokeObjectURL(revokeUrl);
            finishAndDrain();
          };
          if (targetHasBinary && targetFrame.rawBytes) {
            revokeUrl = URL.createObjectURL(new Blob([targetFrame.rawBytes as Uint8Array<ArrayBuffer>], { type: targetMime }));
            img.src = revokeUrl;
          } else {
            img.src = `data:${targetMime};base64,${targetFrame.data}`;
          }
        };

        const loadViaBitmap = () => {
          if (seqToken !== decodeSeqRef.current) return;
          if (typeof createImageBitmap === "function" && (targetHasBinary || typeof atob === "function")) {
            try {
              let blob: Blob;
              if (targetHasBinary && targetFrame.rawBytes) {
                blob = new Blob([targetFrame.rawBytes as Uint8Array<ArrayBuffer>], { type: targetMime });
              } else {
                const bin = atob(targetFrame.data);
                const bytes = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
                blob = new Blob([bytes], { type: targetMime });
              }
              void createImageBitmap(blob).then(commitSource, loadViaImage);
              return;
            } catch {
              // fall through to HTMLImageElement
            }
          }
          loadViaImage();
        };

        if (targetFrame.rawBytes?.length && targetMime === "image/jpeg" && typeof ImageDecoder === "function") {
          void decodePortalJpeg(targetFrame.rawBytes, ImageDecoder).then(commitSource, loadViaBitmap);
        } else {
          loadViaBitmap();
        }
      };

      startDecode(incoming);
    },
    [ensureRenderer, meter],
  );

  useEffect(() => {
    const portalKey = `${item.hostId}\u0000${item.id}`;
    const surfaceId = makePortalSurfaceIdentity(item.hostId, item.id, item.windowId);
    const prevPortalKey = activePortalKeyRef.current;
    const switchedPortal = prevPortalKey !== portalKey;
    const switchedWindowOnly = !switchedPortal && surfaceGateRef.current.identity !== "" && surfaceGateRef.current.identity !== surfaceId;
    const sessionToken = portalSessionLifecycleGuard.acquire(portalKey);
    const observerToken = portalStageObserverArbiter.acquire(portalKey);
    activePortalKeyRef.current = portalKey;
    staleWindowFrameRef.current = switchedWindowOnly ? frame : undefined;
    surfaceGateRef.current = { painted: false, rebuilding: false, streamError: Boolean(item.streamError), captureStalled: false, identity: surfaceId };

    frameDeltasRef.current = [];
    lastFrameArrivalAtRef.current = 0;
    lastCadenceReportAtRef.current = Date.now();
    lastSeqRef.current = -1;

    if (switchedPortal || switchedWindowOnly) {
      stageWheel.clear();
      videoDecoderRef.current?.reset();
      // Cancel any in-flight decode from the previous space/tab and drop its bitmap + canvas pixels
      // so a previous tab's frame NEVER leaks onto a blank or loading destination space.
      decodeSeqRef.current += 1;
      decodingInFlightRef.current = false;
      pendingDecodeFrameRef.current = null;
      const prevSrc = latestSourceRef.current;
      latestSourceRef.current = null;
      if (prevSrc && "close" in prevSrc && typeof prevSrc.close === "function") {
        prevSrc.close();
      }
      liveFrameRef.current = undefined;
      if (switchedPortal) {
        savePortalCanvasHandoff({
          canvas: canvasRef.current, portalKey: prevPortalKey, hasLiveFrame: hasLiveFrameRef.current,
          width: liveDimsRef.current.w, height: liveDimsRef.current.h, seq: lastSeqRef.current,
          captureFromRenderer: rendererRef.current ? (k, w, h, s) => rendererRef.current!.captureHandoffSnapshot(k, w, h, s) : undefined,
          captureFromCanvas: captureCanvasHandoffSnapshot, save: (snap) => portalSnapshotHandoff.save(snap),
        });
      }
      clearPortalCanvasSurface(canvasRef.current, stageRef.current);
    }

    const handoffSnap = switchedWindowOnly ? undefined : portalSnapshotHandoff.get(portalKey);
    const sendViewerLog = (entry: PortalViewerLogEntry) => {
      void Promise.resolve(onSendInputRef.current({ type: "config", viewerLog: entry } as unknown as PortalInputAction)).catch(() => {});
    };
    const fw = new PortalFreezeWatch({
      portalId: item.id,
      callbacks: {
        onBannerChange: (next) => { surfaceGateRef.current.captureStalled = Boolean(next?.captureStalled); setFreezeBanner(next); },
        onRebuildSurface: (epoch, cause, config) => {
          surfaceGateRef.current.rebuilding = true;
          surfaceGateRef.current.painted = false;
          preserveCanvasBeforeRebuild();
          rendererRef.current?.dispose();
          rendererRef.current = null;
          setCanvasEpoch((e) => e + 1);
          const decoder = videoDecoderRef.current;
          const downgradeToImage = Boolean(decoder?.isFallbackToImage() || cause === "video_lost" || fw.totalRenderedFrames === 0);
          if (downgradeToImage) config.videoCodecs = [];
          else decoder?.reset();
          void Promise.resolve(onSendInputRef.current(config)).catch(() => {});
          if (epoch >= 2) {
            void capturePortalFrameOnce(item.hostId, item.id).catch(() => {});
            resubscribePortalFrameStreams(item.hostId, item.id, { disableVideoCodecs: downgradeToImage });
          }
        },
        onViewerLog: sendViewerLog,
      },
    });
    const iw = new PortalInputWatch({
      portalId: item.id,
      callbacks: {
        onBypassFallback: () => {
          const direct = getDirectLink(item.hostId);
          if (direct?.open && direct.linkKind !== "local") direct.evictForStall("input_blackhole");
          const replay = lastTrackedInputRef.current;
          if (replay) void Promise.resolve(onSendInputRef.current(replay)).catch(() => {});
          void Promise.resolve(onSendInputRef.current({ type: "config", keyframe: true })).catch(() => {});
        },
        onViewerLog: sendViewerLog,
      },
    });
    hasSeenPulseRef.current = false;
    freezeWatchRef.current = fw;
    inputWatchRef.current = iw;

    if (handoffSnap && !(handoffSnap.surface instanceof Uint8ClampedArray)) {
      latestSourceRef.current = handoffSnap.surface;
      sourceRenderedRef.current = false;
      liveDimsRef.current = { w: handoffSnap.width, h: handoffSnap.height };
      setLiveDims(liveDimsRef.current);
      hasLiveFrameRef.current = true;
      setHasLiveFrame(true);
      drawCurrentFrameRef.current();
      if (!sourceRenderedRef.current) fw.recordRenderedFrame();
    }

    const propFrame = !switchedWindowOnly && frame && (!frame.portalId || frame.portalId === item.id) ? frame : undefined;
    const cachedFrame = switchedWindowOnly ? undefined : (propFrame ?? selectPortalFrame(portalStore.get(), item.hostId, item.id));
    const hasInitial = Boolean(handoffSnap || cachedFrame || (!switchedPortal && !switchedWindowOnly && latestSourceRef.current));
    hasLiveFrameRef.current = hasInitial;
    setHasLiveFrame(hasInitial);
    if (!hasInitial) {
      blankStartedAtRef.current = Date.now();
    } else if (switchedPortal) {
      blankStartedAtRef.current = null;
    }
    frameCursorVisibleRef.current = Boolean(cachedFrame?.cursorVisible);
    setFrameCursorVisible(frameCursorVisibleRef.current);
    if (cachedFrame) {
      decodeIncomingFrame(cachedFrame);
    } else if (!handoffSnap && item.width && item.height) {
      liveDimsRef.current = { w: item.width, h: item.height };
      setLiveDims(liveDimsRef.current);
    }
    let firstFrameFallbackSent = false;
    const mountedAtMs = Date.now();
    const isStageVisible = () => (typeof document === "undefined" || !document.hidden) && stageSizeRef.current.width > 0 && stageSizeRef.current.height > 0;
    const onVisChange = () => { if (typeof document !== "undefined" && !document.hidden) fw.noteVisibilityResume(); };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisChange);
    const stallWatchTimer = setInterval(() => {
      if (!portalStageObserverArbiter.isPrimary(portalKey, observerToken) || !isStageVisible()) return;
      videoDecoderRef.current?.checkStall();
      if (!firstFrameFallbackSent && fw.totalRenderedFrames === 0 && Date.now() - mountedAtMs >= PORTAL_FIRST_FRAME_VIDEO_FALLBACK_MS) {
        firstFrameFallbackSent = true;
        // Send in-place config downgrade only: never tear down the active stream or launch a competing rpc portal.frame on a slow bridge.
        void Promise.resolve(onSendInputRef.current({ type: "config", keyframe: true, videoCodecs: [] })).catch(() => {});
      }
      fw.evaluate(); iw.evaluate();
    }, Math.min(PORTAL_PULSE_INTERVAL_MS, Math.round(WEBCODECS_STALL_QUEUE_MS / 2)));
    const unsubPulse = subscribePortalPulseDirect(item.hostId, item.id, (ev) => {
      if (!portalStageObserverArbiter.isPrimary(portalKey, observerToken)) return;
      if (ev.kind === "portal_pulse") {
        hasSeenPulseRef.current = true;
        if (ev.pulse.captureStalled) surfaceGateRef.current.captureStalled = true;
        else if (ev.pulse.captureHealthy) surfaceGateRef.current.captureStalled = false;
        fw.recordPulse(ev.pulse); iw.recordPulseInputSeq(ev.pulse.inputSeq);
      } else {
        surfaceGateRef.current.captureStalled = Boolean(ev.heartbeat.captureStalled || !ev.heartbeat.idle);
        fw.recordHeartbeat(Date.now(), ev.heartbeat);
      }
    });
    const unsubDirect = subscribePortalFrameDirect(item.hostId, item.id, (nextFrame) => {
      if (!portalStageObserverArbiter.isPrimary(portalKey, observerToken)) return;
      decodeIncomingFrame(nextFrame);
    });
    return () => {
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisChange);
      clearInterval(stallWatchTimer); unsubPulse(); unsubDirect(); portalStageObserverArbiter.release(portalKey, observerToken);
      freezeWatchRef.current = null; inputWatchRef.current = null; setFreezeBanner(null);
      savePortalCanvasHandoff({
        canvas: canvasRef.current, portalKey, hasLiveFrame: hasLiveFrameRef.current,
        width: liveDimsRef.current.w, height: liveDimsRef.current.h, seq: lastSeqRef.current,
        captureFromRenderer: rendererRef.current ? (k, w, h, s) => rendererRef.current!.captureHandoffSnapshot(k, w, h, s) : undefined,
        captureFromCanvas: captureCanvasHandoffSnapshot, save: (snap) => portalSnapshotHandoff.save(snap),
      });
      // Reconnect race guard: only tear down decoder if no newer attachment owns this portalKey.
      if (portalSessionLifecycleGuard.releaseIfCurrent(portalKey, sessionToken)) {
        videoDecoderRef.current?.reset();
      }
    };
  }, [decodeIncomingFrame, item.hostId, item.id, item.windowId, preserveCanvasBeforeRebuild, stageWheel]);

  const handleManualReconnect = useCallback(() => {
    surfaceGateRef.current.rebuilding = true; surfaceGateRef.current.painted = false;
    preserveCanvasBeforeRebuild();
    freezeWatchRef.current?.recordManualReconnect();
    setFreezeBanner(null);
    rendererRef.current?.dispose();
    rendererRef.current = null;
    setCanvasEpoch((e) => e + 1);
    const fallbackToImg = Boolean(videoDecoderRef.current?.isFallbackToImage() || !hasLiveFrameRef.current);
    if (fallbackToImg) {
      void Promise.resolve(onSendInputRef.current({ type: "config", keyframe: true, videoCodecs: [] })).catch(() => {});
    } else {
      videoDecoderRef.current?.reset();
      void Promise.resolve(onSendInputRef.current({ type: "config", keyframe: true })).catch(() => {});
    }
    resubscribePortalFrameStreams(item.hostId, item.id, { disableVideoCodecs: fallbackToImg });
    void capturePortalFrameOnce(item.hostId, item.id).catch(() => {});
  }, [item.hostId, item.id, preserveCanvasBeforeRebuild]);

  useEffect(() => {
    if (frame && frame !== staleWindowFrameRef.current) decodeIncomingFrame(frame);
  }, [decodeIncomingFrame, frame]);

  const { pointerLocked, pointerLockedRef } = usePortalPointerLock({
    stageRef,
    active: pointerLockActive,
    canLock: controlMode === "pointer" && item.canInteract,
    onLockChange: onPointerLockChange,
    onUnlock: () => {
      if (dragBtnRef.current) {
        dispatchTrackedInput({ type: "pointer", action: "up", nx: cursorPosRef.current.nx, ny: cursorPosRef.current.ny, button: dragBtnRef.current });
        dragBtnRef.current = null;
      }
    },
  });

  useEffect(() => {
    return () => {
      if (leaveTimerRef.current !== null) clearTimeout(leaveTimerRef.current);
      if (moveRafRef.current !== null) cancelAnimationFrame(moveRafRef.current);
      stageWheel.clear();
      decodeSeqRef.current += 1;
      decodingInFlightRef.current = false;
      pendingDecodeFrameRef.current = null;
      liveFrameRef.current = undefined;
      videoDecoderRef.current?.dispose(); videoDecoderRef.current = null;
      rendererRef.current?.dispose(); rendererRef.current = null;
      const prev = latestSourceRef.current; latestSourceRef.current = null;
      if (prev && "close" in prev && typeof prev.close === "function") prev.close();
    };
  }, [stageWheel]);

  const mergeMods = (e?: { metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean }): string[] => {
    const out = new Set<string>(latchedMods);
    if (e?.metaKey) out.add("meta");
    if (e?.ctrlKey) out.add("ctrl");
    if (e?.altKey) out.add("alt");
    if (e?.shiftKey) out.add("shift");
    return [...out];
  };

  const triggerRipple = (nx: number, ny: number, right = false) => {
    setRipple({ id: Date.now() + Math.random(), nx, ny, right });
  };

  // Coalesce pointermove per animation frame WITHOUT blocking on previous network RPC RTT.
  const scheduleMoveFlush = () => {
    if (moveRafRef.current !== null) return;
    moveRafRef.current = requestAnimationFrame(() => {
      moveRafRef.current = null;
      const pend = pendingMoveRef.current;
      if (!pend) return;
      const now = Date.now();
      const localId = localHostIdStore.get();
      const transport = resolvePortalTransport(item.hostId, localId, liveFrameRef.current);
      const isLocal = Boolean((localId && localId === item.hostId) || transport.kind === "local");
      const minInterval = isLocal ? 0 : transport.isDirect ? 8 : 24;
      if (minInterval > 0 && now - lastMoveSentAtRef.current < minInterval) {
        scheduleMoveFlush();
        return;
      }
      const prev = lastMoveCoordRef.current;
      const deadzone = computePointerMoveDeadzone(liveDimsRef.current.w || imgDimsRef.current.w, liveDimsRef.current.h || imgDimsRef.current.h);
      if (prev && Math.hypot(pend.nx - prev.nx, pend.ny - prev.ny) < deadzone && pend.action === "move") {
        pendingMoveRef.current = null;
        return;
      }
      lastMoveSentAtRef.current = now;
      lastMoveCoordRef.current = { nx: pend.nx, ny: pend.ny };
      pendingMoveRef.current = null;
      void Promise.resolve(
        dispatchTrackedInput({
          type: "pointer",
          action: pend.action,
          nx: pend.nx,
          ny: pend.ny,
          button: pend.button,
          ...(pend.mods.length ? { modifiers: pend.mods } : {}),
        }),
      ).catch(() => {});
    });
  };

  const queuePointerMove = (nx: number, ny: number, action: "move" | "drag", button: "left" | "right" | "middle", mods: string[]) => {
    pendingMoveRef.current = { nx, ny, action, button, mods };
    scheduleMoveFlush();
  };

  const queueWheelInput = (nx: number, ny: number, deltaX: number, deltaY: number, mods: string[]) => {
    const localId = localHostIdStore.get();
    const transport = localId === item.hostId ? "local" : resolvePortalTransport(item.hostId, localId, liveFrameRef.current).kind;
    stageWheel.push({ type: "wheel", nx, ny, deltaX, deltaY, ...(mods.length ? { modifiers: mods } : {}) }, dispatchTrackedInput, transport, item.kind === "browser");
  };

  const getStageSurfaceRect = () => {
    const el = stageRef.current;
    if (!el) return { left: 0, top: 0, width: stageSizeRef.current.width, height: stageSizeRef.current.height };
    const sr = el.getBoundingClientRect();
    return resolveStagePointerMetrics(
      { left: sr.left, top: sr.top, width: sr.width, height: sr.height, clientLeft: el.clientLeft, clientTop: el.clientTop, clientWidth: el.clientWidth, clientHeight: el.clientHeight },
      canvasRef.current?.getBoundingClientRect(),
    );
  };

  const clientToNormalized = (clientX: number, clientY: number) => {
    const contentW = liveDimsRef.current.w || imgW;
    const contentH = liveDimsRef.current.h || imgH;
    if (!stageRef.current) return { nx: 0.5, ny: 0.5, guestX: contentW / 2, guestY: contentH / 2, inside: true };
    const surface = getStageSurfaceRect();
    const mapped = stagePointToGuestPoint(clientX - surface.left, clientY - surface.top, {
      stageWidth: surface.width, stageHeight: surface.height, contentWidth: contentW, contentHeight: contentH,
      zoom: zoomRef.current, panX: panRef.current.x, panY: panRef.current.y,
    });
    return {
      nx: Math.min(1, Math.max(0, mapped.x / Math.max(1, contentW))),
      ny: Math.min(1, Math.max(0, mapped.y / Math.max(1, contentH))),
      guestX: mapped.x, guestY: mapped.y, inside: mapped.inside,
    };
  };

  const wheelHandlerRef = useRef<(e: WheelEvent) => void>(() => {});
  wheelHandlerRef.current = (e: WheelEvent) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const curZoom = zoomRef.current;
      const nextZoom = computeWheelPinchNextZoom(curZoom, e.deltaY, e.deltaMode);
      if (nextZoom === curZoom) return;
      const surface = getStageSurfaceRect();
      const anchored = computeAnchoredPortalZoom({
        stageWidth: surface.width, stageHeight: surface.height,
        contentWidth: liveDimsRef.current.w || imgDimsRef.current.w,
        contentHeight: liveDimsRef.current.h || imgDimsRef.current.h,
        currentZoom: curZoom, currentPanX: panRef.current.x, currentPanY: panRef.current.y, nextZoom,
        anchorStageX: e.clientX - surface.left, anchorStageY: e.clientY - surface.top,
      });
      zoomRef.current = anchored.zoom;
      panRef.current = { x: anchored.panX, y: anchored.panY };
      onZoomChange(anchored.zoom);
      onPanChange({ x: anchored.panX, y: anchored.panY });
      return;
    }
    if (controlMode === "view" || !item.canInteract) return;
    const pt = controlMode === "trackpad" || pointerLockedRef.current ? { ...cursorPosRef.current, inside: true } : clientToNormalized(e.clientX, e.clientY);
    if (!pt.inside) return;
    e.preventDefault();
    const mods = mergeMods(e);
    const targetEl = (e.currentTarget as HTMLElement | null) ?? stageRef.current;
    const style = e.deltaMode === 1 && targetEl ? getComputedStyle(targetEl) : undefined;
    const line = style ? parseFloat(style.lineHeight) || parseFloat(style.fontSize) : 1;
    const [dx, dy] = wheelPixels(e.deltaX, e.deltaY, e.deltaMode, line, stageSizeRef.current.width, stageSizeRef.current.height);
    queueWheelInput(pt.nx, pt.ny, dx, dy, mods);
  };

  useEffect(() => {
    const el = stageOuterRef.current ?? stageRef.current;
    if (!el || typeof el.addEventListener !== "function") return;
    const listener = (e: WheelEvent) => wheelHandlerRef.current(e);
    el.addEventListener("wheel", listener, { passive: false });
    return () => el.removeEventListener("wheel", listener);
  }, []);

  // Screen overlay coordinate corresponding to remote `(nx, ny)` so cursor stays crisp at any zoom (including < 100%) / pan.
  const activeContentW = liveDimsRef.current.w || imgW, activeContentH = liveDimsRef.current.h || imgH;
  const stageFrameRect = computePortalFrameRect({
    stageWidth: stageSize.width, stageHeight: stageSize.height, contentWidth: activeContentW, contentHeight: activeContentH, zoom, panX: pan.x, panY: pan.y,
  });
  const cursorCssX = stageFrameRect.left + cursorNxNy.nx * stageFrameRect.width;
  const cursorCssY = stageFrameRect.top + cursorNxNy.ny * stageFrameRect.height;
  const resolvedAgentCursorActive = Boolean(agentCursorActive ?? frameCursorVisible);
  const showOverlayCursor = shouldShowPortalOverlayCursor({
    hasLiveFrame, controlMode, showRemoteCursor, hovering: hovering || pointerLocked, agentCursorActive: resolvedAgentCursorActive, hasExternalGhostPointer,
  });
  const resolvedRemoteCursor = remoteCursorStyle?.trim() || "default";
  const stageCursorStyle = resolvePortalStageCursorStyle({
    controlMode, zoom, showRemoteCursor, remoteCursorStyle: resolvedRemoteCursor, insideContent, pointerLocked, isOsDesktopStream: item.kind === "window", hasLiveFrame, hasExternalGhostPointer,
  });

  // Report stage geometry and cursor ownership telemetry (deduplicated so high-FPS frames never spam logs).
  useEffect(() => {
    if (!hasLiveFrame || stageSize.width <= 0 || stageSize.height <= 0) return;
    const viewportW = item.width || imgW, viewportH = item.height || imgH;
    const key = `${stageSize.width}x${stageSize.height}:${imgW}x${imgH}:${viewportW}x${viewportH}:${zoom.toFixed(2)}`;
    if (lastGeomDiagKeyRef.current === key) return;
    lastGeomDiagKeyRef.current = key;
    trackBrowserStageGeometry({
      engine: item.aiBrowserSpaceId ? "cdp" : "portal",
      stageWidth: stageSize.width, stageHeight: stageSize.height, frameWidth: imgW, frameHeight: imgH,
      viewportWidth: viewportW, viewportHeight: viewportH, dpr: typeof window !== "undefined" ? Math.min(2, window.devicePixelRatio || 1) : 1, zoom,
    });
  }, [hasLiveFrame, imgH, imgW, item.aiBrowserSpaceId, item.height, item.width, stageSize.height, stageSize.width, zoom]);

  const resolvedRemoteCursorRef = useRef(resolvedRemoteCursor);
  resolvedRemoteCursorRef.current = resolvedRemoteCursor;

  useEffect(() => {
    if (!hasLiveFrame) return;
    const overlayCount = (showOverlayCursor ? 1 : 0) + (hasExternalGhostPointer ? 1 : 0);
    const owner: "agent" | "user" | "none" = hasExternalGhostPointer || resolvedAgentCursorActive ? "agent" : hovering || controlMode === "trackpad" ? "user" : "none";
    const key = `${owner}:${overlayCount}:${hovering}`;
    if (lastCursorDiagKeyRef.current === key) return;
    lastCursorDiagKeyRef.current = key;
    trackBrowserCursorState({ engine: item.aiBrowserSpaceId ? "cdp" : "portal", owner, overlayCount, hovering, cursorKind: resolvedRemoteCursorRef.current });
  }, [controlMode, hasExternalGhostPointer, hasLiveFrame, hovering, item.aiBrowserSpaceId, resolvedAgentCursorActive, showOverlayCursor]);

  const showFreezeNotice = Boolean(freezeBanner && !(item.streamError && !hasLiveFrame));
  const freezeNoticeLayout = showFreezeNotice ? resolveFreezeNoticeLayoutMode(noticeBoxSize.width, noticeBoxSize.height) : "standard";

  return (
    <div
      ref={stageOuterRef}
      className={`portal-stage is-flex-shell${controlMode === "trackpad" ? " is-trackpad" : ""}${showFreezeNotice ? ` has-freeze-notice is-notice-${freezeNoticeLayout}` : ""}`}
      style={{ cursor: stageCursorStyle }}
      tabIndex={0}
      aria-label="远程桌面与窗口交互舞台"
      onPointerEnter={() => {
        if (leaveTimerRef.current !== null) {
          clearTimeout(leaveTimerRef.current);
          leaveTimerRef.current = null;
        }
        if (!hoveringRef.current) {
          hoveringRef.current = true;
          setHovering(true);
        }
      }}
      onPointerLeave={() => {
        // Debounce transient pointerleave events (e.g. cursor crossing overlays/toolbars)
        // so cursor ownership never flaps owner=none <-> owner=user across adjacent frames.
        if (leaveTimerRef.current !== null) clearTimeout(leaveTimerRef.current);
        leaveTimerRef.current = setTimeout(() => {
          leaveTimerRef.current = null;
          hoveringRef.current = false;
          setHovering(false);
          onStagePointerHover?.(null);
        }, 80);
        if (dragBtnRef.current) {
          dispatchTrackedInput({
            type: "pointer",
            action: "up",
            nx: cursorPosRef.current.nx,
            ny: cursorPosRef.current.ny,
            button: dragBtnRef.current,
          });
          dragBtnRef.current = null;
        }
      }}
      onPointerDown={(e) => {
        if (controlMode !== "view" && item.canInteract && imeInputRef.current) {
          imeInputRef.current.focus({ preventScroll: true });
        } else {
          (stageOuterRef.current ?? stageRef.current)?.focus({ preventScroll: true });
        }
        if (controlMode === "view") {
          if (zoom > 1) {
            e.currentTarget.setPointerCapture?.(e.pointerId);
            panDragRef.current = { startX: e.clientX, startY: e.clientY, origX: pan.x, origY: pan.y };
          }
          return;
        }
        if (controlMode === "trackpad") {
          e.currentTarget.setPointerCapture?.(e.pointerId);
          pointersRef.current.set(e.pointerId, {
            x: e.clientX,
            y: e.clientY,
            downX: e.clientX,
            downY: e.clientY,
            downAt: Date.now(),
          });
          if (pointersRef.current.size === 2) {
            const pts = [...pointersRef.current.values()];
            const dx = pts[0]!.x - pts[1]!.x;
            const dy = pts[0]!.y - pts[1]!.y;
            twoFingerRef.current = {
              startDist: Math.max(12, Math.hypot(dx, dy)),
              startZoom: zoom,
              prevMidX: (pts[0]!.x + pts[1]!.x) / 2,
              prevMidY: (pts[0]!.y + pts[1]!.y) / 2,
              moved: false,
            };
          } else if (pointersRef.current.size === 1) {
            const gap = Date.now() - tapHistoryRef.current.at;
            if (gap < 280 && !dragLocked) {
              // Double-tap-and-hold starts a native drag gesture after movement.
              tpDragActiveRef.current = false;
            }
          }
          return;
        }

        // Direct pointer mode
        if (!item.canInteract) return;
        const btn: "left" | "right" | "middle" = e.button === 2 ? "right" : e.button === 1 ? "middle" : "left";
        const pt = pointerLockedRef.current
          ? { nx: cursorPosRef.current.nx, ny: cursorPosRef.current.ny, inside: true }
          : clientToNormalized(e.clientX, e.clientY);
        if (!pt.inside) return;
        e.preventDefault();
        if (!pointerLockedRef.current) e.currentTarget.setPointerCapture?.(e.pointerId);
        const { nx, ny } = pt;
        cursorPosRef.current = { nx, ny };
        setCursorNxNy({ nx, ny });
        dragBtnRef.current = btn;
        pendingMoveRef.current = null;
        const mods = mergeMods(e);
        triggerRipple(nx, ny, btn === "right");
        void dispatchTrackedInput({ type: "pointer", action: "down", nx, ny, button: btn, ...(mods.length ? { modifiers: mods } : {}) });
      }}
      onPointerMove={(e) => {
        if (controlMode === "view") {
          if (panDragRef.current) {
            const dx = e.clientX - panDragRef.current.startX;
            const dy = e.clientY - panDragRef.current.startY;
            onPanChange(clampPortalPan(
              { x: panDragRef.current.origX + dx, y: panDragRef.current.origY + dy },
              { stageWidth: stageSize.width, stageHeight: stageSize.height, contentWidth: activeContentW, contentHeight: activeContentH, zoom },
            ));
          }
          return;
        }
        if (controlMode === "trackpad") {
          const prev = pointersRef.current.get(e.pointerId);
          if (!prev) return;
          const dx = e.clientX - prev.x;
          const dy = e.clientY - prev.y;
          prev.x = e.clientX;
          prev.y = e.clientY;

          if (pointersRef.current.size >= 2 && twoFingerRef.current) {
            const pts = [...pointersRef.current.values()];
            const dist = Math.max(12, Math.hypot(pts[0]!.x - pts[1]!.x, pts[0]!.y - pts[1]!.y));
            const midX = (pts[0]!.x + pts[1]!.x) / 2;
            const midY = (pts[0]!.y + pts[1]!.y) / 2;
            const tf = twoFingerRef.current;
            const ratio = dist / tf.startDist;
            if (Math.abs(ratio - 1) > 0.12) {
              tf.moved = true;
              const sr = stageRef.current?.getBoundingClientRect();
              const nextZoom = Math.min(4, Math.max(1, Math.round(tf.startZoom * ratio * 100) / 100));
              const anchored = computeAnchoredPortalZoom({
                stageWidth: stageSize.width, stageHeight: stageSize.height,
                contentWidth: activeContentW, contentHeight: activeContentH,
                currentZoom: zoom, currentPanX: pan.x, currentPanY: pan.y, nextZoom,
                anchorStageX: sr ? midX - sr.left : stageSize.width / 2,
                anchorStageY: sr ? midY - sr.top : stageSize.height / 2,
              });
              onZoomChange(anchored.zoom);
              onPanChange({ x: anchored.panX, y: anchored.panY });
            } else {
              const sdx = midX - tf.prevMidX;
              const sdy = midY - tf.prevMidY;
              if (Math.hypot(sdx, sdy) > 1.5) {
                tf.moved = true;
                queueWheelInput(cursorPosRef.current.nx, cursorPosRef.current.ny, -sdx * 2, -sdy * 2, []);
              }
            }
            tf.prevMidX = midX;
            tf.prevMidY = midY;
            return;
          }

          if (Math.hypot(e.clientX - prev.downX, e.clientY - prev.downY) > 6 && !tpDragActiveRef.current) {
            const gap = Date.now() - tapHistoryRef.current.at;
            if (gap < 320 || dragLocked) {
              tpDragActiveRef.current = true;
              if (!dragLocked) {
                dispatchTrackedInput({ type: "pointer", action: "down", nx: cursorPosRef.current.nx, ny: cursorPosRef.current.ny, button: "left" });
              }
            }
          }
          const next = stepTrackpadCursor(cursorPosRef.current, dx, dy, stageFrameRect.width, stageFrameRect.height);
          cursorPosRef.current = next;
          setCursorNxNy(next);
          const mods = mergeMods(e);
          queuePointerMove(next.nx, next.ny, dragLocked || tpDragActiveRef.current ? "drag" : "move", "left", mods);
          return;
        }

        if (!item.canInteract) return;
        if (pointerLockedRef.current) {
          const next = stepRelativePointerLockCursor(cursorPosRef.current, e.movementX, e.movementY, stageFrameRect.width, stageFrameRect.height);
          cursorPosRef.current = next;
          if (showOverlayCursor) setCursorNxNy(next);
          if (!insideContentRef.current) { insideContentRef.current = true; setInsideContent(true); }
          const mods = mergeMods(e);
          queuePointerMove(next.nx, next.ny, dragBtnRef.current ? "drag" : "move", dragBtnRef.current ?? "left", mods);
          return;
        }
        const pt = clientToNormalized(e.clientX, e.clientY);
        if (insideContentRef.current !== pt.inside) {
          insideContentRef.current = pt.inside;
          setInsideContent(pt.inside);
        }
        onStagePointerHover?.({ guestX: pt.guestX, guestY: pt.guestY, inside: pt.inside });
        if (!pt.inside && !dragBtnRef.current) return;
        const { nx, ny } = pt;
        cursorPosRef.current = { nx, ny };
        if (showOverlayCursor) setCursorNxNy({ nx, ny });
        const mods = mergeMods(e);
        queuePointerMove(nx, ny, dragBtnRef.current ? "drag" : "move", dragBtnRef.current ?? "left", mods);
      }}
      onPointerUp={(e) => {
        if (controlMode === "view") {
          panDragRef.current = null;
          return;
        }
        if (controlMode === "trackpad") {
          const tracked = pointersRef.current.get(e.pointerId);
          pointersRef.current.delete(e.pointerId);
          const cur = cursorPosRef.current;
          if (twoFingerRef.current) {
            const hadMoved = twoFingerRef.current.moved;
            if (pointersRef.current.size < 2) twoFingerRef.current = null;
            if (!hadMoved && tracked && Date.now() - tracked.downAt < 260) {
              triggerRipple(cur.nx, cur.ny, true);
              dispatchTrackedInput({ type: "pointer", action: "click", nx: cur.nx, ny: cur.ny, button: "right" });
            }
            return;
          }
          if (tpDragActiveRef.current && !dragLocked) {
            tpDragActiveRef.current = false;
            dispatchTrackedInput({ type: "pointer", action: "up", nx: cur.nx, ny: cur.ny, button: "left" });
            return;
          }
          if (tracked) {
            const moved = Math.hypot(e.clientX - tracked.downX, e.clientY - tracked.downY);
            const dur = Date.now() - tracked.downAt;
            if (moved <= 6 && dur < 280) {
              if (dragLocked) {
                setDragLocked(false);
                dispatchTrackedInput({ type: "pointer", action: "up", nx: cur.nx, ny: cur.ny, button: "left" });
                return;
              }
              const now = Date.now();
              const isDbl = now - tapHistoryRef.current.at < 280;
              tapHistoryRef.current = { at: now, nx: cur.nx, ny: cur.ny };
              const mods = mergeMods(e);
              triggerRipple(cur.nx, cur.ny, false);
              dispatchTrackedInput({ type: "pointer", action: isDbl ? "dblclick" : "click", nx: cur.nx, ny: cur.ny, button: "left", ...(mods.length ? { modifiers: mods } : {}) });
              if (latchedMods.length) onConsumeLatchedMods();
            }
          }
          return;
        }

        const btn = dragBtnRef.current;
        if (!btn) return;
        dragBtnRef.current = null;
        pendingMoveRef.current = null;
        const { nx, ny } = pointerLockedRef.current ? cursorPosRef.current : clientToNormalized(e.clientX, e.clientY);
        cursorPosRef.current = { nx, ny };
        const mods = mergeMods(e);
        void dispatchTrackedInput({ type: "pointer", action: "up", nx, ny, button: btn, ...(mods.length ? { modifiers: mods } : {}) });
        if (latchedMods.length) onConsumeLatchedMods();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        if (controlMode === "trackpad") {
          const cur = cursorPosRef.current;
          triggerRipple(cur.nx, cur.ny, true);
          dispatchTrackedInput({ type: "pointer", action: "click", nx: cur.nx, ny: cur.ny, button: "right" });
        }
      }}
      onKeyDown={(e) => {
        if (controlMode === "view" || !item.canInteract) return;
        if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "v") return;
        const mods = mergeMods(e);
        if (e.key === "Meta" || e.key === "Control" || e.key === "Alt" || e.key === "Shift") return;
        // When focused on the hidden IME sink, let native `onInput` / `onCompositionEnd` deliver printable text once.
        if (e.target === imeInputRef.current && e.key.length === 1 && mods.length === 0) {
          return;
        }
        e.preventDefault();
        if (e.key.length === 1 && mods.length === 0) {
          dispatchTrackedInput({ type: "text", text: e.key });
        } else {
          dispatchTrackedInput({ type: "key", key: e.key, action: "press", ...(mods.length ? { modifiers: mods } : {}) });
        }
        if (latchedMods.length) onConsumeLatchedMods();
      }}
      onPaste={(e) => {
        if (controlMode === "view" || !item.canInteract) return;
        const clipText = e.clipboardData.getData("text/plain");
        if (clipText) {
          e.preventDefault(); lastPasteAtRef.current = Date.now();
          if (imeInputRef.current) imeInputRef.current.value = "";
          dispatchTrackedInput({ type: "text", text: clipText });
        }
      }}
    >
      {showFreezeNotice && freezeNoticeLayout === "standard" ? (
        <PortalFreezeNotice banner={freezeBanner!} stageWidth={noticeBoxSize.width} stageHeight={noticeBoxSize.height} placement="top" onReconnect={handleManualReconnect} />
      ) : null}
      <div ref={stageRef} className="portal-stage-viewport">
      <textarea
        ref={imeInputRef} className="portal-ime-sink" aria-hidden="true" tabIndex={-1}
        autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
        onCompositionStart={() => { composingRef.current = true; }}
        onCompositionEnd={(e) => {
          composingRef.current = false; const committed = e.currentTarget.value || e.data || ""; e.currentTarget.value = "";
          if (committed && controlMode !== "view" && item.canInteract) dispatchTrackedInput({ type: "text", text: committed });
        }}
        onInput={(e) => {
          if (composingRef.current) return; const val = e.currentTarget.value; e.currentTarget.value = "";
          if (!val || controlMode === "view" || !item.canInteract) return;
          if (Date.now() - lastPasteAtRef.current < 80) return;
          dispatchTrackedInput({ type: "text", text: val });
        }}
      />
      {hasLiveFrame ? (
        <canvas key={canvasEpoch} ref={canvasRef} className="portal-stage-canvas" />
      ) : (
        placeholder
      )}

      {pointerLocked ? (
        <div className="portal-cap-pill accent" data-testid="portal-pointer-lock-pill" style={{ position: "absolute", top: 10, left: "50%", transform: "translateX(-50%)", zIndex: 10, pointerEvents: "none", display: "inline-flex", alignItems: "center", gap: 5 }}>
          <Crosshair size={12} /><span>精准锁定 · 按 Esc 退出</span>
        </div>
      ) : null}

      {hasLiveFrame && renderStageOverlay ? renderStageOverlay(stageFrameRect) : null}

      {showOverlayCursor ? (
        <div
          className="portal-remote-cursor"
          style={{ left: `${cursorCssX}px`, top: `${cursorCssY}px` }}
          aria-hidden
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
            <path
              d="M5 3L19 12.2L12.1 13.7L8.6 20L5 3Z"
              fill="#ffffff"
              stroke="#18121e"
              strokeWidth="2"
              strokeLinejoin="round"
            />
          </svg>
        </div>
      ) : null}

      {ripple ? (
        <span
          key={ripple.id}
          className={`portal-click-ripple${ripple.right ? " is-right" : ""}`}
          style={{
            left: `${stageFrameRect.left + ripple.nx * stageFrameRect.width}px`,
            top: `${stageFrameRect.top + ripple.ny * stageFrameRect.height}px`,
          }}
          aria-hidden
        />
      ) : null}

      {controlMode === "trackpad" && hasLiveFrame ? (
        <div className="portal-trackpad-bar" onPointerDown={(e) => e.stopPropagation()} onPointerUp={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
          <PocketButton size="sm" variant="soft" onClick={() => { triggerRipple(cursorNxNy.nx, cursorNxNy.ny, false); dispatchTrackedInput({ type: "pointer", action: "click", nx: cursorNxNy.nx, ny: cursorNxNy.ny, button: "left", ...(latchedMods.length ? { modifiers: latchedMods } : {}) }); if (latchedMods.length) onConsumeLatchedMods(); }}>左键</PocketButton>
          <PocketButton size="sm" variant="soft" onClick={() => { triggerRipple(cursorNxNy.nx, cursorNxNy.ny, true); dispatchTrackedInput({ type: "pointer", action: "click", nx: cursorNxNy.nx, ny: cursorNxNy.ny, button: "right", ...(latchedMods.length ? { modifiers: latchedMods } : {}) }); if (latchedMods.length) onConsumeLatchedMods(); }}>右键</PocketButton>
          <PocketButton size="sm" variant="ghost" onClick={() => { dispatchTrackedInput({ type: "pointer", action: "click", nx: cursorNxNy.nx, ny: cursorNxNy.ny, button: "middle" }); }}>中键</PocketButton>
          <PocketButton size="sm" variant={dragLocked ? "primary" : "ghost"} onClick={() => { const next = !dragLocked; setDragLocked(next); dispatchTrackedInput({ type: "pointer", action: next ? "down" : "up", nx: cursorNxNy.nx, ny: cursorNxNy.ny, button: "left" }); }}>
            {dragLocked ? <Lock size={12} /> : <Unlock size={12} />}<span>{dragLocked ? "松开拖拽" : "拖拽锁定"}</span>
          </PocketButton>
          {Math.abs(zoom - 1) > 0.01 ? (
            <PocketButton size="sm" variant="ghost" onClick={() => { onZoomChange(1); onPanChange({ x: 0, y: 0 }); }}><RotateCcw size={12} /><span>{Math.round(zoom * 100)}%</span></PocketButton>
          ) : null}
        </div>
      ) : null}
      </div>
      {showFreezeNotice && freezeNoticeLayout === "compact" ? (
        <PortalFreezeNotice banner={freezeBanner!} stageWidth={noticeBoxSize.width} stageHeight={noticeBoxSize.height} placement="bottom" onReconnect={handleManualReconnect} />
      ) : null}
    </div>
  );
}
