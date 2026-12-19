import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import type { LiveAvatarRigConfigV1 } from "@herdr-pocket/protocol";
import { assetUrl } from "../lib/bridge";
import type { CompanionMood } from "../lib/assistantAvatarStore";
import { evaluateLiveAvatarPose } from "../lib/liveAvatar/deform";
import { splitUploadedImageDataUrl } from "../lib/liveAvatar/localSplitter";
import {
  createLiveAvatarPhysicsState,
  triggerLiveAvatarTapHop,
} from "../lib/liveAvatar/physics";
import { resolveLiveAvatarPresetManifest } from "../lib/liveAvatar/presets";
import type {
  LiveAvatarCustomUploadLayers,
  LiveAvatarManualOverrides,
} from "../lib/liveAvatar/types";
import {
  LiveAvatarWebGLRenderer,
  type LiveAvatarRenderStats,
} from "../lib/liveAvatar/webglRenderer";
import { useEnvironmentMotionPaused } from "./XiaoyangLivingSvg";

const SMALL_CANVAS_MAX_PX = 28;
const SMALL_CANVAS_FPS = 15;
const FPS_REPORT_INTERVAL_MS = 450;

export interface LiveAvatarCanvasProps {
  rig: LiveAvatarRigConfigV1;
  size: number;
  mood?: CompanionMood;
  speaking?: boolean;
  interactive?: boolean;
  reducedMotion?: boolean;
  overrides?: LiveAvatarManualOverrides;
  customLayers?: LiveAvatarCustomUploadLayers | null;
  customSourceDataUrl?: string | null;
  hiddenLayerIds?: ReadonlySet<string>;
  soloLayerId?: string | null;
  showWireframe?: boolean;
  shape?: "circle" | "rounded";
  className?: string;
  canvasRef?: RefObject<HTMLCanvasElement | null>;
  onStats?: (stats: LiveAvatarRenderStats & { fps: number }) => void;
  testId?: string;
}

export const LiveAvatarCanvas = memo(function LiveAvatarCanvas({
  rig,
  size,
  mood = "idle",
  speaking = false,
  interactive = true,
  reducedMotion = false,
  overrides,
  customLayers,
  customSourceDataUrl,
  hiddenLayerIds,
  soloLayerId = null,
  showWireframe = false,
  shape = "rounded",
  className = "",
  canvasRef: externalCanvasRef,
  onStats,
  testId,
}: LiveAvatarCanvasProps) {
  const internalCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const canvasRef = externalCanvasRef ?? internalCanvasRef;
  const rendererRef = useRef<LiveAvatarWebGLRenderer | null>(null);
  const physicsRef = useRef(createLiveAvatarPhysicsState());
  const pointerRef = useRef<{ x: number; y: number; active: boolean }>({
    x: 0,
    y: 0,
    active: false,
  });

  const [autoCustomLayers, setAutoCustomLayers] = useState<LiveAvatarCustomUploadLayers | null>(null);
  const [backend, setBackend] = useState<"webgl2" | "canvas2d">("webgl2");
  const [layersReadySeq, setLayersReadySeq] = useState(0);

  const motionPaused = useEnvironmentMotionPaused(reducedMotion);
  const effectiveCustomLayers = customLayers ?? autoCustomLayers;

  // Hydrate custom-upload layers automatically when rendering outside the DIY modal (e.g. stage)
  useEffect(() => {
    if (customLayers || rig.presetId !== "custom-upload" || !customSourceDataUrl) {
      setAutoCustomLayers(null);
      return;
    }
    let cancelled = false;
    void splitUploadedImageDataUrl(customSourceDataUrl, rig.customLayout)
      .then((built) => {
        if (!cancelled) setAutoCustomLayers(built);
      })
      .catch(() => {
        if (!cancelled) setAutoCustomLayers(null);
      });
    return () => {
      cancelled = true;
    };
  }, [customLayers, customSourceDataUrl, rig.customLayout, rig.presetId]);

  const manifest = useMemo(() => resolveLiveAvatarPresetManifest(rig.presetId), [rig.presetId]);

  const activeLayers = useMemo(() => {
    if (rig.presetId === "custom-upload" && effectiveCustomLayers) {
      return effectiveCustomLayers.layers;
    }
    return manifest.layers;
  }, [effectiveCustomLayers, manifest.layers, rig.presetId]);

  const resolveLayerSrc = useCallback(
    (asset: string) => {
      if (asset.startsWith("custom:") && effectiveCustomLayers) {
        const key = asset.slice("custom:".length);
        const dataUrl = effectiveCustomLayers.layerDataUrls[key] ?? "";
        return /^data:image\/(?:png|webp|jpeg);base64,/i.test(dataUrl) ? dataUrl : "";
      }
      if (!asset.startsWith("live-rigs/") || asset.includes("..")) {
        return "";
      }
      return assetUrl(asset);
    },
    [effectiveCustomLayers],
  );

  // Create WebGL2 (or Canvas2D fallback) renderer once per canvas lifetime
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = typeof window !== "undefined" ? Math.min(2, window.devicePixelRatio || 1) : 1;
    canvas.width = Math.max(1, Math.round(size * dpr));
    canvas.height = Math.max(1, Math.round(size * dpr));
    const renderer = new LiveAvatarWebGLRenderer(canvas);
    rendererRef.current = renderer;
    setBackend(renderer.backend);
    return () => {
      renderer.dispose();
      if (rendererRef.current === renderer) {
        rendererRef.current = null;
      }
    };
  }, [canvasRef]);

  // Resize backing store cleanly when display size changes
  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    const dpr = typeof window !== "undefined" ? Math.min(2, window.devicePixelRatio || 1) : 1;
    renderer.resize(size * dpr, size * dpr);
  }, [size]);

  // Upload layer textures whenever preset or custom split changes
  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    let alive = true;
    void renderer.setLayers(activeLayers, resolveLayerSrc).then(() => {
      if (!alive) return;
      setLayersReadySeq((n) => n + 1);
      const st = renderer.getStats();
      onStats?.({ ...st, fps: 0 });
    });
    return () => {
      alive = false;
    };
  }, [activeLayers, onStats, resolveLayerSrc]);

  // Keep latest render parameters in a ref so the rAF loop never restarts on every slider tick
  const paramsRef = useRef({
    rig,
    mood,
    speaking,
    overrides,
    hiddenLayerIds,
    soloLayerId,
    showWireframe,
    headPivot: manifest.headPivot,
    onStats,
  });
  paramsRef.current = {
    rig,
    mood,
    speaking,
    overrides,
    hiddenLayerIds,
    soloLayerId,
    showWireframe,
    headPivot: manifest.headPivot,
    onStats,
  };

  // Global gentle pointer-gaze tracking when interactive & enabled
  useEffect(() => {
    if (!interactive || !rig.motion.pointerFollow || motionPaused) {
      pointerRef.current.active = false;
      return;
    }
    const onPointerMove = (e: PointerEvent) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const cx = rect.left + rect.width * 0.5;
      const cy = rect.top + rect.height * 0.5;
      const radius = Math.max(rect.width * 1.4, 220);
      const nx = Math.max(-1, Math.min(1, (e.clientX - cx) / radius));
      const ny = Math.max(-1, Math.min(1, (e.clientY - cy) / radius));
      pointerRef.current = { x: nx, y: ny, active: true };
    };
    const onPointerLeave = () => {
      pointerRef.current.active = false;
    };
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("blur", onPointerLeave);
    document.addEventListener("mouseleave", onPointerLeave);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("blur", onPointerLeave);
      document.removeEventListener("mouseleave", onPointerLeave);
    };
  }, [canvasRef, interactive, motionPaused, rig.motion.pointerFollow]);

  // 60fps rAF loop with strict energy-saving freeze when hidden / calm / reduced-motion
  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;

    const renderSingleFrame = (elapsedSec: number, dtSec: number, frozen: boolean) => {
      const p = paramsRef.current;
      const pose = evaluateLiveAvatarPose({
        rig: p.rig,
        physics: physicsRef.current,
        mood: p.mood,
        elapsedSec,
        dtSec,
        pointerX: pointerRef.current.x,
        pointerY: pointerRef.current.y,
        pointerActive: pointerRef.current.active,
        speaking: p.speaking,
        overrides: p.overrides,
        reducedMotion: frozen,
      });
      renderer.render({
        rig: p.rig,
        pose,
        headPivot: p.headPivot,
        hiddenLayerIds: p.hiddenLayerIds,
        soloLayerId: p.soloLayerId,
        showWireframe: p.showWireframe,
      });
    };

    if (motionPaused || reducedMotion) {
      renderSingleFrame(0, 0, true);
      return;
    }

    const isSmall = size <= SMALL_CANVAS_MAX_PX;
    const minFrameMs = isSmall ? 1000 / SMALL_CANVAS_FPS : 0;
    let rafId = 0;
    const startMs = performance.now();
    let lastMs = startMs;
    let lastDrawMs = startMs - minFrameMs;
    let fpsFrames = 0;
    let fpsWindowStart = startMs;

    const tick = (nowMs: number) => {
      if (minFrameMs > 0 && nowMs - lastDrawMs < minFrameMs) {
        rafId = requestAnimationFrame(tick);
        return;
      }
      const dtSec = Math.max(0, (nowMs - lastMs) / 1000);
      const elapsedSec = (nowMs - startMs) / 1000;
      lastMs = nowMs;
      lastDrawMs = nowMs;

      renderSingleFrame(elapsedSec, dtSec, false);

      fpsFrames += 1;
      const windowElapsed = nowMs - fpsWindowStart;
      if (windowElapsed >= FPS_REPORT_INTERVAL_MS && paramsRef.current.onStats) {
        const fps = Math.round((fpsFrames * 1000) / windowElapsed);
        fpsFrames = 0;
        fpsWindowStart = nowMs;
        paramsRef.current.onStats({ ...renderer.getStats(), fps });
      }
      rafId = requestAnimationFrame(tick);
    };

    renderSingleFrame(0, 0.016, false);
    rafId = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafId);
    };
  }, [layersReadySeq, motionPaused, reducedMotion, size]);

  // Re-render immediate frame when frozen (reduced-motion/paused) and rig params change
  useEffect(() => {
    if (!motionPaused && !reducedMotion) return;
    const renderer = rendererRef.current;
    if (!renderer) return;
    const pose = evaluateLiveAvatarPose({
      rig,
      physics: physicsRef.current,
      mood,
      elapsedSec: 0,
      dtSec: 0,
      pointerX: 0,
      pointerY: 0,
      pointerActive: false,
      speaking,
      overrides,
      reducedMotion: true,
    });
    renderer.render({
      rig,
      pose,
      headPivot: manifest.headPivot,
      hiddenLayerIds,
      soloLayerId,
      showWireframe,
    });
  }, [
    hiddenLayerIds,
    layersReadySeq,
    manifest.headPivot,
    mood,
    motionPaused,
    overrides,
    reducedMotion,
    rig,
    showWireframe,
    soloLayerId,
    speaking,
  ]);

  const handlePointerDown = useCallback(() => {
    if (!interactive || motionPaused || reducedMotion) return;
    triggerLiveAvatarTapHop(physicsRef.current, rig.motion.physicsStrength);
  }, [interactive, motionPaused, reducedMotion, rig.motion.physicsStrength]);

  return (
    <span
      className={`la-canvas-shell is-${shape}${interactive ? " is-interactive" : ""}${className ? ` ${className}` : ""}`}
      style={{
        width: size,
        height: size,
        backgroundColor: "#FFFFFF",
      }}
      data-testid={testId}
      data-live-avatar-bg="#FFFFFF"
      data-live-avatar-backend={backend}
      data-live-avatar-preset={rig.presetId}
      onPointerDown={handlePointerDown}
    >
      <canvas
        ref={canvasRef}
        className="la-canvas-el"
        width={size}
        height={size}
        style={{
          width: size,
          height: size,
          display: "block",
          backgroundColor: "#FFFFFF",
        }}
      />
    </span>
  );
});
