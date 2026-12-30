/**
 * Hardware-Accelerated Mobile Portal Video Render Surface (R-02).
 *
 * Provides a zero-Base64 WebCodecs (`VideoDecoder` + `<canvas>`) hardware video decode
 * bridge for Web / HarmonyOS WebView environments, while gracefully signaling fallback
 * (`onFallbackToRaster`) on React Native runtimes without native H.264/HEVC surface decode.
 */
import { forwardRef, memo, useEffect, useImperativeHandle, useRef } from "react";
import { Platform, StyleSheet, View } from "react-native";
import type { PortalDecodeMode, PortalFramePayload } from "@herdr-pocket/protocol";
import {
  MobilePortalVideoDecoderController,
  detectMobilePortalVideoCapabilities,
  type MobilePortalDecodeTelemetrySnapshot,
} from "../lib/mobilePortalVideoPipeline";

export interface MobilePortalVideoStageHandle {
  pushVideoFrame: (frame: PortalFramePayload) => Promise<"decoded_video" | "dropped_awaiting_keyframe" | "use_raster">;
  getDecodeMode: () => PortalDecodeMode;
  getAdvertisedCodecs: () => ("h264" | "hevc")[];
  reset: () => void;
}

export interface MobilePortalVideoStageProps {
  visible: boolean;
  zoom: number;
  panOffsetX: number;
  panOffsetY: number;
  onFrameRendered: (dims: { width?: number; height?: number }, seq: number, bytes: number) => void;
  onFallbackToRaster: (reason: string) => void;
  onRequestKeyframe: (reason: string) => void;
  onTelemetry?: (snap: MobilePortalDecodeTelemetrySnapshot) => void;
}

type WebCodecsDecoderLike = {
  state: string;
  configure: (cfg: { codec: string; optimizeForLatency?: boolean; hardwareAcceleration?: string }) => void;
  decode: (chunk: unknown) => void;
  reset: () => void;
  close: () => void;
};

type VideoFrameLike = {
  displayWidth?: number;
  displayHeight?: number;
  codedWidth?: number;
  codedHeight?: number;
  close: () => void;
};

function resolveCodecString(codec?: string): string {
  return codec === "hevc" ? "hvc1.1.6.L93.B0" : "avc1.42001f";
}

export const MobilePortalVideoStage = memo(
  forwardRef<MobilePortalVideoStageHandle, MobilePortalVideoStageProps>(function MobilePortalVideoStage(
    { visible, zoom, panOffsetX, panOffsetY, onFrameRendered, onFallbackToRaster, onRequestKeyframe, onTelemetry },
    ref,
  ) {
    const canvasRef = useRef<unknown>(null);
    const decoderRef = useRef<WebCodecsDecoderLike | null>(null);
    const configuredCodecRef = useRef<string | null>(null);
    const lastMetaRef = useRef<{ seq: number; bytes: number }>({ seq: 0, bytes: 0 });
    const onRenderedRef = useRef(onFrameRendered);
    onRenderedRef.current = onFrameRendered;
    const onFallbackRef = useRef(onFallbackToRaster);
    onFallbackRef.current = onFallbackToRaster;
    const onKeyframeRef = useRef(onRequestKeyframe);
    onKeyframeRef.current = onRequestKeyframe;
    const onTelemetryRef = useRef(onTelemetry);
    onTelemetryRef.current = onTelemetry;

    const closeDecoder = () => {
      try {
        decoderRef.current?.close();
      } catch {
        // ignore close errors
      }
      decoderRef.current = null;
      configuredCodecRef.current = null;
    };

    const controllerRef = useRef<MobilePortalVideoDecoderController | null>(null);
    if (!controllerRef.current) {
      const caps = detectMobilePortalVideoCapabilities();
      controllerRef.current = new MobilePortalVideoDecoderController({
        capabilities: caps,
        onFallbackToRaster: (reason) => {
          closeDecoder();
          onFallbackRef.current(reason);
        },
        onRequestKeyframe: (reason) => onKeyframeRef.current(reason),
        onTelemetry: (snap) => onTelemetryRef.current?.(snap),
        decodeHardwareFrame: async (frame) => {
          const g = globalThis as {
            VideoDecoder?: new (init: { output: (vf: VideoFrameLike) => void; error: (e: unknown) => void }) => WebCodecsDecoderLike;
            EncodedVideoChunk?: new (init: { type: "key" | "delta"; timestamp: number; data: Uint8Array }) => unknown;
          };
          if (typeof g.VideoDecoder !== "function" || typeof g.EncodedVideoChunk !== "function" || !frame.rawBytes?.byteLength) {
            return false;
          }
          const codecStr = resolveCodecString(frame.codec);
          if (!decoderRef.current || decoderRef.current.state === "closed") {
            decoderRef.current = new g.VideoDecoder({
              output: (vf) => {
                try {
                  const canvas = canvasRef.current as {
                    width: number;
                    height: number;
                    getContext?: (k: string) => { drawImage: (img: unknown, x: number, y: number, w: number, h: number) => void } | null;
                  } | null;
                  const w = vf.displayWidth || vf.codedWidth || frame.width || 1280;
                  const h = vf.displayHeight || vf.codedHeight || frame.height || 720;
                  if (canvas && typeof canvas.getContext === "function") {
                    if (canvas.width !== w) canvas.width = w;
                    if (canvas.height !== h) canvas.height = h;
                    const ctx = canvas.getContext("2d");
                    ctx?.drawImage(vf, 0, 0, w, h);
                  }
                  onRenderedRef.current({ width: w, height: h }, lastMetaRef.current.seq, lastMetaRef.current.bytes);
                } finally {
                  vf.close();
                }
              },
              error: () => {
                closeDecoder();
                onFallbackRef.current("webcodecs_runtime_error");
              },
            });
            configuredCodecRef.current = null;
          }
          if (configuredCodecRef.current !== codecStr) {
            decoderRef.current.configure({
              codec: codecStr,
              optimizeForLatency: true,
              hardwareAcceleration: "prefer-hardware",
            });
            configuredCodecRef.current = codecStr;
          }
          lastMetaRef.current = {
            seq: typeof frame.seq === "number" ? frame.seq : 0,
            bytes: frame.rawBytes.byteLength,
          };
          const chunk = new g.EncodedVideoChunk({
            type: frame.keyframe ? "key" : "delta",
            timestamp: typeof frame.captureUs === "number" ? frame.captureUs : Date.now() * 1_000,
            data: frame.rawBytes,
          });
          decoderRef.current.decode(chunk);
          return true;
        },
      });
    }

    useEffect(() => () => closeDecoder(), []);

    useImperativeHandle(
      ref,
      () => ({
        pushVideoFrame: (frame) => controllerRef.current!.ingestFrame(frame),
        getDecodeMode: () => controllerRef.current!.decodeMode,
        getAdvertisedCodecs: () => controllerRef.current!.advertisedVideoCodecs,
        reset: () => {
          closeDecoder();
          controllerRef.current?.resetForStream();
        },
      }),
      [],
    );

    if (!visible || Platform.OS !== "web") return null;
    const CanvasTag = "canvas" as unknown as React.ComponentType<Record<string, unknown>>;
    return (
      <View
        pointerEvents="none"
        style={[
          styles.layer,
          { transform: [{ translateX: panOffsetX }, { translateY: panOffsetY }, { scale: zoom }] },
        ]}
      >
        <CanvasTag
          ref={canvasRef}
          style={{ width: "100%", height: "100%", objectFit: "contain" }}
        />
      </View>
    );
  }),
);

const styles = StyleSheet.create({
  layer: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    width: "100%",
    height: "100%",
    zIndex: 3,
  },
});
