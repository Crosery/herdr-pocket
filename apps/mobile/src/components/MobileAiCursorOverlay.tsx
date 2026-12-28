/**
 * Mobile Virtual AI Cursor Overlay (`MobileAiCursorOverlay`) with:
 * - Tapered SVG trajectory trail (`fromX/fromY` + recent cursor path, zero non-Path SVG primitives)
 * - Target spotlight box (`cursor.box`)
 * - Mode indicators for `type`, `scroll`, and `drag`
 * - Zoom/pan-invariant normalized-coordinate click & double-click ripples synchronized with arrival
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Animated, Easing, View } from "react-native";
import { Text } from "react-native-paper";
import Svg, { Path } from "react-native-svg";
import type { BrowserCursorOverlay } from "@herdr-pocket/protocol";
import {
  computeMobileAiCursorProjection,
  computeMobileContainedBox,
  projectMobileNormalizedPoint,
  type MobileAiCursorProjection,
  type MobileCursorOpKind,
} from "../lib/portalCursorMath";

export {
  computeMobileAiCursorProjection,
  computeMobileContainedBox,
  projectMobileNormalizedPoint,
  type MobileAiCursorProjection,
  type MobileCursorOpKind,
};

export interface MobileAiCursorPalette {
  primary: string;
  onPrimary: string;
  surface: string;
  accentContainer: string;
  accentText: string;
}

const AI_CURSOR_STALE_MS = 5_500;
const TRAIL_MAX_POINTS = 5;

export interface MobileAiCursorOverlayProps {
  palette: MobileAiCursorPalette;
  portalId: string;
  cursor?: BrowserCursorOverlay;
  ownership?: string;
  boxW: number;
  boxH: number;
  imgW?: number;
  imgH?: number;
  zoom: number;
  panOffsetX: number;
  panOffsetY: number;
  onActiveChange?: (active: boolean) => void;
  persistWhileWorking?: boolean;
  nowTickOverride?: number;
  classifyOp: (rawOp?: string) => MobileCursorOpKind;
  sanitizeLabel: (rawLabel?: string) => string;
  isFreshCursor: (
    cursor: BrowserCursorOverlay | undefined,
    ownership: string | undefined,
    nowMs: number,
    persistWhileWorking: boolean,
  ) => cursor is BrowserCursorOverlay;
  labelFontFamily?: string;
  pillRadius?: number;
}

export function MobileAiCursorOverlay({
  palette: p,
  portalId,
  cursor,
  ownership,
  boxW,
  boxH,
  imgW,
  imgH,
  zoom,
  panOffsetX,
  panOffsetY,
  onActiveChange,
  persistWhileWorking = true,
  nowTickOverride,
  classifyOp,
  sanitizeLabel,
  isFreshCursor,
  labelFontFamily,
  pillRadius = 999,
}: MobileAiCursorOverlayProps) {
  const [internalNowTick, setInternalNowTick] = useState<number>(() => Date.now());
  const nowTick = nowTickOverride ?? internalNowTick;
  // Store active ripple in normalized (0..1) frame coordinates so live zoom/pan never drifts it.
  const [rippleNorm, setRippleNorm] = useState<{ nx: number; ny: number } | null>(null);
  const [trailNormPts, setTrailNormPts] = useState<Array<{ nx: number; ny: number }>>([]);

  const animX = useRef(new Animated.Value(0)).current;
  const animY = useRef(new Animated.Value(0)).current;
  const opacityAnim = useRef(new Animated.Value(0)).current;
  const pressScale = useRef(new Animated.Value(1)).current;
  const ripple1Scale = useRef(new Animated.Value(0.35)).current;
  const ripple1Opacity = useRef(new Animated.Value(0)).current;
  const ripple2Scale = useRef(new Animated.Value(0.35)).current;
  const ripple2Opacity = useRef(new Animated.Value(0)).current;

  const hasMountedPosRef = useRef(false);
  const lastPortalIdRef = useRef(portalId);
  const lastRippleSigRef = useRef("");
  const lastTrailSigRef = useRef("");

  useEffect(() => {
    if (nowTickOverride !== undefined || persistWhileWorking || !cursor || ownership !== "agentWorking") return;
    const now = Date.now();
    setInternalNowTick(now);
    const remaining = AI_CURSOR_STALE_MS - Math.max(0, now - cursor.at);
    if (remaining <= 0) return;
    const timer = setTimeout(() => setInternalNowTick(Date.now()), remaining + 32);
    return () => clearTimeout(timer);
  }, [cursor?.at, nowTickOverride, ownership, persistWhileWorking]);

  const visible = isFreshCursor(cursor, ownership, nowTick, persistWhileWorking) && boxW > 0 && boxH > 0;

  useEffect(() => {
    onActiveChange?.(visible);
    return () => {
      onActiveChange?.(false);
    };
  }, [onActiveChange, visible]);

  const projected = useMemo(() => {
    if (!visible || !cursor) return null;
    return computeMobileAiCursorProjection({
      cursor,
      boxW,
      boxH,
      imgW,
      imgH,
      zoom,
      panOffsetX,
      panOffsetY,
      classifyOp,
      sanitizeLabel,
    });
  }, [boxH, boxW, classifyOp, cursor, imgH, imgW, panOffsetX, panOffsetY, sanitizeLabel, visible, zoom]);

  useEffect(() => {
    if (lastPortalIdRef.current !== portalId) {
      lastPortalIdRef.current = portalId;
      hasMountedPosRef.current = false;
      lastRippleSigRef.current = "";
      lastTrailSigRef.current = "";
      setRippleNorm(null);
      setTrailNormPts([]);
    }
    if (!visible || !projected || !cursor) {
      hasMountedPosRef.current = false;
      opacityAnim.setValue(0);
      ripple1Opacity.setValue(0);
      ripple2Opacity.setValue(0);
      setRippleNorm(null);
      setTrailNormPts([]);
      return;
    }

    const trailSig = `${portalId}:${cursor.at}:${projected.nx.toFixed(4)}:${projected.ny.toFixed(4)}`;
    if (lastTrailSigRef.current !== trailSig) {
      lastTrailSigRef.current = trailSig;
      setTrailNormPts((prev) => {
        const next = [...prev, { nx: projected.nx, ny: projected.ny }];
        return next.length > TRAIL_MAX_POINTS ? next.slice(next.length - TRAIL_MAX_POINTS) : next;
      });
    }

    if (!hasMountedPosRef.current) {
      hasMountedPosRef.current = true;
      animX.setValue(projected.x);
      animY.setValue(projected.y);
      Animated.timing(opacityAnim, {
        toValue: 1,
        duration: 130,
        easing: Easing.out(Easing.quad),
        useNativeDriver: true,
      }).start();
    } else {
      Animated.parallel([
        Animated.timing(animX, {
          toValue: projected.x,
          duration: 170,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: true,
        }),
        Animated.timing(animY, {
          toValue: projected.y,
          duration: 170,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: true,
        }),
      ]).start();
    }

    if (projected.opKind === "click" || projected.opKind === "dblclick") {
      const sig = `${portalId}:${cursor.at}:${projected.opKind}`;
      if (lastRippleSigRef.current !== sig) {
        lastRippleSigRef.current = sig;
        setRippleNorm({ nx: projected.nx, ny: projected.ny });

        pressScale.setValue(1);
        Animated.sequence([
          Animated.delay(90),
          Animated.timing(pressScale, { toValue: 0.84, duration: 75, easing: Easing.out(Easing.quad), useNativeDriver: true }),
          Animated.timing(pressScale, { toValue: 1, duration: 135, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
        ]).start();

        ripple1Scale.setValue(0.35);
        ripple1Opacity.setValue(0);
        Animated.sequence([
          Animated.delay(90),
          Animated.parallel([
            Animated.timing(ripple1Scale, { toValue: 1.85, duration: 430, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
            Animated.sequence([
              Animated.timing(ripple1Opacity, { toValue: 0.88, duration: 30, useNativeDriver: true }),
              Animated.timing(ripple1Opacity, { toValue: 0, duration: 400, easing: Easing.out(Easing.quad), useNativeDriver: true }),
            ]),
          ]),
        ]).start();

        if (projected.opKind === "dblclick") {
          ripple2Scale.setValue(0.35);
          ripple2Opacity.setValue(0);
          Animated.sequence([
            Animated.delay(200),
            Animated.parallel([
              Animated.timing(ripple2Scale, { toValue: 2.05, duration: 440, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
              Animated.sequence([
                Animated.timing(ripple2Opacity, { toValue: 0.8, duration: 40, useNativeDriver: true }),
                Animated.timing(ripple2Opacity, { toValue: 0, duration: 400, easing: Easing.out(Easing.quad), useNativeDriver: true }),
              ]),
            ]),
          ]).start();
        }
      }
    }
  }, [
    animX,
    animY,
    cursor,
    opacityAnim,
    portalId,
    pressScale,
    projected,
    ripple1Opacity,
    ripple1Scale,
    ripple2Opacity,
    ripple2Scale,
    visible,
  ]);

  if (!visible || !projected || ownership !== "agentWorking") return null;

  const flipPillLeft = projected.x > boxW - 116;
  const rippleScreen = rippleNorm
    ? projectMobileNormalizedPoint({
        nx: rippleNorm.nx,
        ny: rippleNorm.ny,
        boxW,
        boxH,
        imgW,
        imgH,
        zoom,
        panOffsetX,
        panOffsetY,
      })
    : null;

  const trailPath = (() => {
    if (projected.fromX !== undefined && projected.fromY !== undefined) {
      return `M ${projected.fromX.toFixed(1)} ${projected.fromY.toFixed(1)} L ${projected.x.toFixed(1)} ${projected.y.toFixed(1)}`;
    }
    if (trailNormPts.length < 2) return null;
    const pts = trailNormPts.map((pt) =>
      projectMobileNormalizedPoint({ nx: pt.nx, ny: pt.ny, boxW, boxH, imgW, imgH, zoom, panOffsetX, panOffsetY }),
    );
    return pts.map((pt, idx) => `${idx === 0 ? "M" : "L"} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`).join(" ");
  })();

  const modeBadge =
    projected.opKind === "type"
      ? "输入中"
      : projected.opKind === "scroll"
        ? "滚动中"
        : projected.opKind === "drag"
          ? "拖拽中"
          : "";
  const pillText = projected.label || modeBadge;

  return (
    <View pointerEvents="none" style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, overflow: "hidden" }}>
      {trailPath ? (
        <Svg
          width={boxW}
          height={boxH}
          viewBox={`0 0 ${Math.max(1, boxW)} ${Math.max(1, boxH)}`}
          style={{ position: "absolute", top: 0, left: 0 }}
        >
          <Path
            d={trailPath}
            stroke={p.primary}
            strokeWidth={projected.opKind === "drag" ? 2.6 : 2}
            strokeOpacity={projected.opKind === "drag" ? 0.72 : 0.42}
            strokeDasharray={projected.opKind === "drag" ? "6,4" : undefined}
            strokeLinecap="round"
            strokeLinejoin="round"
            fill="none"
          />
        </Svg>
      ) : null}

      {projected.targetBox ? (
        <View
          style={{
            position: "absolute",
            left: projected.targetBox.left,
            top: projected.targetBox.top,
            width: projected.targetBox.width,
            height: projected.targetBox.height,
            borderRadius: 6,
            borderWidth: 1.5,
            borderColor: p.primary,
            backgroundColor: p.accentContainer,
            opacity: 0.24,
          }}
        />
      ) : null}

      {rippleScreen ? (
        <>
          <Animated.View
            style={{
              position: "absolute",
              left: rippleScreen.x - 18,
              top: rippleScreen.y - 18,
              width: 36,
              height: 36,
              borderRadius: 18,
              borderWidth: 2,
              borderColor: p.primary,
              backgroundColor: p.accentContainer,
              opacity: ripple1Opacity,
              transform: [{ scale: ripple1Scale }],
            }}
          />
          <Animated.View
            style={{
              position: "absolute",
              left: rippleScreen.x - 18,
              top: rippleScreen.y - 18,
              width: 36,
              height: 36,
              borderRadius: 18,
              borderWidth: 1.5,
              borderColor: p.accentText,
              opacity: ripple2Opacity,
              transform: [{ scale: ripple2Scale }],
            }}
          />
        </>
      ) : null}

      <Animated.View
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          opacity: opacityAnim,
          transform: [{ translateX: animX }, { translateY: animY }],
        }}
      >
        <Animated.View
          style={{
            marginLeft: -2.5,
            marginTop: -1.8,
            transform: [{ scale: pressScale }],
          }}
        >
          <Svg width={20} height={22} viewBox="0 0 20 22" fill="none">
            <Path
              d="M2.5 1.8L17.4 10.6L10.3 12.1L7.3 19.2L2.5 1.8Z"
              fill={p.primary}
              stroke={p.surface}
              strokeWidth={1.6}
              strokeLinejoin="round"
            />
          </Svg>
        </Animated.View>
        {pillText ? (
          <View
            style={{
              position: "absolute",
              top: 18,
              ...(flipPillLeft ? { right: 6 } : { left: 14 }),
              maxWidth: 120,
              paddingHorizontal: 7,
              paddingVertical: 2,
              borderRadius: pillRadius,
              backgroundColor: p.primary,
              borderWidth: 1,
              borderColor: p.surface,
            }}
          >
            <Text numberOfLines={1} style={{ fontSize: 10.5, fontFamily: labelFontFamily, color: p.onPrimary }}>
              {pillText}
            </Text>
          </View>
        ) : null}
      </Animated.View>
    </View>
  );
}
