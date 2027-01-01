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
import { splitUploadedImageDataUrl } from "../lib/liveAvatar/localSplitter";
import { localFaceArt, MIANMIAN_PORTRAIT, studioLayers } from "../lib/liveAvatar/faceArt";
import { isMianmian } from "../lib/liveAvatar/faceShaping";
import { resolveLiveAvatarPresetManifest } from "../lib/liveAvatar/presets";
import {
  getSharedLiveAvatarEngine,
  type LiveAvatarSlotParams,
} from "../lib/liveAvatar/sharedEngine";
import type {
  LiveAvatarCustomUploadLayers,
  LiveAvatarManualOverrides,
} from "../lib/liveAvatar/types";
import type { LiveAvatarRenderStats } from "../lib/liveAvatar/webglRenderer";
import { useEnvironmentMotionPaused } from "./XiaoyangLivingSvg";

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

function buildCustomLayerSetKey(
  customLayers: LiveAvatarCustomUploadLayers | null,
): string {
  if (!customLayers) return "preset:cloud-lamb";
  const src = customLayers.sourceDataUrl;
  const sig = `${src.length}:${src.slice(-24)}:${JSON.stringify(customLayers.layout)}`;
  return `custom:${sig}`;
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
  const slotIdRef = useRef<number | null>(null);

  const [autoCustomLayers, setAutoCustomLayers] = useState<LiveAvatarCustomUploadLayers | null>(null);
  const [backend, setBackend] = useState<"webgl2" | "canvas2d">("webgl2");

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
    return studioLayers(rig);
  }, [effectiveCustomLayers, rig]);

  const layerSetKey = useMemo(() => {
    if (rig.presetId === "custom-upload" && effectiveCustomLayers) {
      return buildCustomLayerSetKey(effectiveCustomLayers);
    }
    const variant = isMianmian(rig) ? ":mianmian" : rig.customLayout ? ":face" : "";
    return `preset:${manifest.id}${variant}`;
  }, [effectiveCustomLayers, manifest.id, rig]);

  const resolveLayerSrc = useCallback(
    (asset: string) => {
      if (asset.startsWith("custom:") && effectiveCustomLayers) {
        const key = asset.slice("custom:".length);
        const dataUrl = effectiveCustomLayers.layerDataUrls[key] ?? "";
        return /^data:image\/(?:png|webp|jpeg);base64,/i.test(dataUrl) ? dataUrl : "";
      }
      const local = localFaceArt(asset);
      if (local) return local;
      if (asset !== MIANMIAN_PORTRAIT && (!asset.startsWith("live-rigs/") || asset.includes(".."))) {
        return "";
      }
      return assetUrl(asset);
    },
    [effectiveCustomLayers],
  );

  const backingSize = useMemo(() => {
    const dpr = typeof window !== "undefined" ? Math.min(2, window.devicePixelRatio || 1) : 1;
    return Math.max(1, Math.round(size * dpr));
  }, [size]);

  const slotParams: LiveAvatarSlotParams = useMemo(
    () => ({
      rig,
      layerSetKey,
      layers: activeLayers,
      resolveSrc: resolveLayerSrc,
      headPivot: manifest.headPivot,
      displaySize: size,
      backingSize,
      mood,
      speaking,
      interactive,
      motionPaused,
      reducedMotion,
      overrides,
      hiddenLayerIds,
      soloLayerId,
      showWireframe,
      onStats,
      onBackendChange: setBackend,
    }),
    [
      activeLayers,
      backingSize,
      hiddenLayerIds,
      interactive,
      layerSetKey,
      manifest.headPivot,
      mood,
      motionPaused,
      onStats,
      overrides,
      reducedMotion,
      resolveLayerSrc,
      rig,
      showWireframe,
      size,
      soloLayerId,
      speaking,
    ],
  );

  // Register once with the singleton shared WebGL2 compositor (<= 1 WebGL2 context app-wide)
  const initialParamsRef = useRef(slotParams);
  initialParamsRef.current = slotParams;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const engine = getSharedLiveAvatarEngine();
    const id = engine.register(canvas, initialParamsRef.current);
    slotIdRef.current = id;
    return () => {
      engine.unregister(id);
      if (slotIdRef.current === id) {
        slotIdRef.current = null;
      }
    };
  }, [canvasRef]);

  // Push lightweight parameter updates into the shared scheduler without recreating contexts
  useEffect(() => {
    const id = slotIdRef.current;
    if (id === null) return;
    getSharedLiveAvatarEngine().update(id, slotParams);
  }, [slotParams]);

  const handlePointerDown = useCallback(() => {
    const id = slotIdRef.current;
    if (id === null) return;
    getSharedLiveAvatarEngine().triggerTapHop(id);
  }, []);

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
      data-live-avatar-id={rig.id}
      onPointerDown={handlePointerDown}
    >
      <canvas
        ref={canvasRef}
        className="la-canvas-el"
        width={backingSize}
        height={backingSize}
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
