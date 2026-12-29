/**
 * Multi-skin live agent status indicator glyphs + nameless 3×2 visual picker sheet.
 *
 * Supports all 6 protocol skins (`equalizer` default, `radar`, `beacon`, `sector`, `arc`, `spark`)
 * across `working | done | blocked | idle | offline | error` in Light & Dark themes.
 *
 * - Runs smooth native-driver `Animated` loops (`useNativeDriver: true`) ONLY for active
 *   `working` state while the app is foregrounded and reduced-motion is off.
 * - Never freezes on user idle; pauses cleanly on app background or OS reduced-motion.
 * - Visual picker renders ONLY the 4 live glyphs per card with ZERO visible scheme names.
 */
import { memo, useEffect, useState, useSyncExternalStore, type ComponentType } from "react";
import * as ReactNative from "react-native";
import { AccessibilityInfo, AppState, Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import {
  STATUS_INDICATOR_SKINS,
  normalizeStatusIndicatorSkin,
  type StatusIndicatorSkin,
} from "@herdr-pocket/protocol";
import { createSharedMotionStateController } from "../lib/mobileRenderStability";
import { useSettings } from "../lib/store";
import { triggerCommitHaptic } from "../theme/pocketMotion";
import { fonts, makePalette, radius, space, type Palette } from "../theme/tokens";
import type { PocketSheet as PocketSheetType } from "./pocket";

let themeUsePalette: (() => Palette) | null = null;
try { const m = typeof require === "function" ? (require("../theme/theme") as { usePalette?: () => Palette }) : null; if (typeof m?.usePalette === "function") themeUsePalette = m.usePalette; } catch { /* test sandbox */ }
const FALLBACK_PALETTE = makePalette(false);
const useSafePalette = (explicit?: Palette): Palette => explicit ?? (themeUsePalette ? themeUsePalette() : FALLBACK_PALETTE);

type AnySvgComponent = ComponentType<Record<string, unknown>>;
let Svg: AnySvgComponent = View as unknown as AnySvgComponent;
let Circle: AnySvgComponent = View as unknown as AnySvgComponent;
let Path: AnySvgComponent = View as unknown as AnySvgComponent;
let Rect: AnySvgComponent = View as unknown as AnySvgComponent;
try {
  // Metro statically resolves literal require("react-native-svg") synchronously at bundle time;
  // minimal Node unit-test harnesses without a react-native-svg stub cleanly fall back to View.
  const svgMod = (globalThis as { __POCKET_TEST_SVG__?: Record<string, AnySvgComponent> }).__POCKET_TEST_SVG__
    ?? (typeof require === "function" ? (require("react-native-svg") as Record<string, AnySvgComponent>) : null);
  if (svgMod) {
    Svg = svgMod.default ?? svgMod.Svg ?? (View as unknown as AnySvgComponent);
    Circle = svgMod.Circle ?? (View as unknown as AnySvgComponent);
    Path = svgMod.Path ?? (View as unknown as AnySvgComponent);
    Rect = svgMod.Rect ?? (View as unknown as AnySvgComponent);
  }
} catch {
  // Fallback stays View in non-Metro test sandboxes.
}

const AnimatedApi = (ReactNative as { Animated?: typeof ReactNative.Animated }).Animated;
const EasingApi = (ReactNative as { Easing?: typeof ReactNative.Easing }).Easing;
const AnimatedView: AnySvgComponent = (AnimatedApi?.View ?? View) as unknown as AnySvgComponent;
const sinInOut = EasingApi?.inOut && EasingApi?.sin ? EasingApi.inOut(EasingApi.sin) : undefined;
const cubicOut = EasingApi?.out && EasingApi?.cubic ? EasingApi.out(EasingApi.cubic) : undefined;
const linearEase = EasingApi?.linear;

export type StatusIndicatorGlyphState = "working" | "done" | "blocked" | "idle" | "offline" | "error";

const PREVIEW_STATES: readonly StatusIndicatorGlyphState[] = ["working", "done", "blocked", "idle"] as const;

const EQ_CYCLE_HALF_MS = 525;
const EQ_STAGGER_2_MS = 180;
const EQ_STAGGER_3_MS = 360;
const RADAR_SPIN_MS = 1400;
const BEACON_PING_MS = 1800;
const SECTOR_SPIN_MS = 2200;
const ARC_SPIN_MS = 900;
const SPARK_HALF_MS = 900;

const sharedWorkingMotion = createSharedMotionStateController({
  getInitialAppActive: () => AppState.currentState === "active",
  subscribeAppActive: (onChange) => {
    const appSub = AppState.addEventListener("change", (next) => {
      onChange(next === "active");
    });
    return () => appSub.remove();
  },
  readReduceMotion: () =>
    AccessibilityInfo.isReduceMotionEnabled()
      .then((val) => Boolean(val))
      .catch(() => false),
  subscribeReduceMotion: (onChange) => {
    const motionSub = AccessibilityInfo.addEventListener("reduceMotionChanged", (val) => {
      onChange(Boolean(val));
    });
    return () => motionSub.remove();
  },
});

const noopMotionSubscribe = () => () => {};
const getDisabledMotionSnapshot = () => false;

function useWorkingMotionEnabled(active: boolean): boolean {
  const getSnapshot = active ? sharedWorkingMotion.getSnapshot : getDisabledMotionSnapshot;
  return useSyncExternalStore(
    active ? sharedWorkingMotion.subscribe : noopMotionSubscribe,
    getSnapshot,
    getSnapshot,
  );
}

const CheckPathSvg = memo(function CheckPathSvg({ size, color, strokeWidth = 2.1 }: { size: number; color: string; strokeWidth?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 12 12" fill="none">
      <Path
        d="M2.5 6.3L5 8.8L9.6 3.5"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
});

const EqualizerWorking = memo(function EqualizerWorking({ color, size, animate }: { color: string; size: number; animate: boolean }) {
  const [b1] = useState(() => (AnimatedApi?.Value ? new AnimatedApi.Value(0.65) : null));
  const [b2] = useState(() => (AnimatedApi?.Value ? new AnimatedApi.Value(1) : null));
  const [b3] = useState(() => (AnimatedApi?.Value ? new AnimatedApi.Value(0.75) : null));

  useEffect(() => {
    if (!AnimatedApi || !b1 || !b2 || !b3) return;
    if (!animate) {
      b1.stopAnimation();
      b2.stopAnimation();
      b3.stopAnimation();
      b1.setValue(0.75);
      b2.setValue(1);
      b3.setValue(0.8);
      return;
    }
    const makeBarLoop = (val: ReactNative.Animated.Value, delayMs: number) =>
      AnimatedApi.sequence([
        ...(delayMs > 0 && typeof AnimatedApi.delay === "function" ? [AnimatedApi.delay(delayMs)] : []),
        AnimatedApi.loop(
          AnimatedApi.sequence([
            AnimatedApi.timing(val, { toValue: 1, duration: EQ_CYCLE_HALF_MS, easing: sinInOut, useNativeDriver: true }),
            AnimatedApi.timing(val, { toValue: 0.45, duration: EQ_CYCLE_HALF_MS, easing: sinInOut, useNativeDriver: true }),
          ]),
        ),
      ]);
    const l1 = makeBarLoop(b1, 0);
    const l2 = makeBarLoop(b2, EQ_STAGGER_2_MS);
    const l3 = makeBarLoop(b3, EQ_STAGGER_3_MS);
    l1.start();
    l2.start();
    l3.start();
    return () => {
      l1.stop();
      l2.stop();
      l3.stop();
    };
  }, [animate, b1, b2, b3]);

  const k = size / 16;
  const barW = Math.max(2, 2.3 * k);
  const h1 = 5.5 * k;
  const h2 = 11 * k;
  const h3 = 7.5 * k;
  return (
    <View
      style={{
        width: size,
        height: Math.round(14 * k),
        flexDirection: "row",
        alignItems: "flex-end",
        justifyContent: "center",
        gap: 2,
        paddingBottom: 1,
      }}
    >
      <AnimatedView
        style={{
          width: barW,
          height: h1,
          borderRadius: barW / 2,
          backgroundColor: color,
          ...(b1 ? { transform: [{ translateY: h1 / 2 }, { scaleY: b1 }, { translateY: -h1 / 2 }] } : null),
        }}
      />
      <AnimatedView
        style={{
          width: barW,
          height: h2,
          borderRadius: barW / 2,
          backgroundColor: color,
          ...(b2 ? { transform: [{ translateY: h2 / 2 }, { scaleY: b2 }, { translateY: -h2 / 2 }] } : null),
        }}
      />
      <AnimatedView
        style={{
          width: barW,
          height: h3,
          borderRadius: barW / 2,
          backgroundColor: color,
          ...(b3 ? { transform: [{ translateY: h3 / 2 }, { scaleY: b3 }, { translateY: -h3 / 2 }] } : null),
        }}
      />
    </View>
  );
});

const RadarWorking = memo(function RadarWorking({ color, size, animate }: { color: string; size: number; animate: boolean }) {
  const [spin] = useState(() => (AnimatedApi?.Value ? new AnimatedApi.Value(0) : null));

  useEffect(() => {
    if (!AnimatedApi || !spin) return;
    if (!animate) {
      spin.stopAnimation();
      spin.setValue(0);
      return;
    }
    const loop = AnimatedApi.loop(
      AnimatedApi.timing(spin, { toValue: 1, duration: RADAR_SPIN_MS, easing: linearEase, useNativeDriver: true }),
    );
    loop.start();
    return () => loop.stop();
  }, [animate, spin]);

  const rotate = spin && typeof spin.interpolate === "function" ? spin.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] }) : "0deg";
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
      <AnimatedView style={{ width: size, height: size, transform: [{ rotate }] }}>
        <Svg width={size} height={size} viewBox="0 0 15 15">
          <Rect x="6.2" y="6.2" width="2.6" height="2.6" rx="0.7" fill={color} opacity={0.95} />
          <Rect x="6.2" y="1.0" width="2.5" height="2.5" rx="0.6" fill={color} opacity={1} />
          <Rect x="10.0" y="2.4" width="2.5" height="2.5" rx="0.6" fill={color} opacity={0.78} />
          <Rect x="11.5" y="6.2" width="2.5" height="2.5" rx="0.6" fill={color} opacity={0.56} />
          <Rect x="10.0" y="10.0" width="2.5" height="2.5" rx="0.6" fill={color} opacity={0.38} />
          <Rect x="6.2" y="11.5" width="2.5" height="2.5" rx="0.6" fill={color} opacity={0.24} />
          <Rect x="2.4" y="10.0" width="2.5" height="2.5" rx="0.6" fill={color} opacity={0.18} />
          <Rect x="1.0" y="6.2" width="2.5" height="2.5" rx="0.6" fill={color} opacity={0.28} />
          <Rect x="2.4" y="2.4" width="2.5" height="2.5" rx="0.6" fill={color} opacity={0.52} />
        </Svg>
      </AnimatedView>
    </View>
  );
});

const BeaconWorking = memo(function BeaconWorking({ color, size, animate }: { color: string; size: number; animate: boolean }) {
  const [pulse] = useState(() => (AnimatedApi?.Value ? new AnimatedApi.Value(0) : null));

  useEffect(() => {
    if (!AnimatedApi || !pulse) return;
    if (!animate) {
      pulse.stopAnimation();
      pulse.setValue(0.35);
      return;
    }
    const loop = AnimatedApi.loop(
      AnimatedApi.sequence([
        AnimatedApi.timing(pulse, { toValue: 1, duration: BEACON_PING_MS, easing: cubicOut, useNativeDriver: true }),
        AnimatedApi.timing(pulse, { toValue: 0, duration: 0, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [animate, pulse]);

  const canInterp = Boolean(pulse && typeof pulse.interpolate === "function");
  const scale = canInterp ? pulse!.interpolate({ inputRange: [0, 1], outputRange: [0.75, 1.55] }) : 1;
  const opacity = canInterp ? pulse!.interpolate({ inputRange: [0, 0.75, 1], outputRange: [0.85, 0, 0] }) : 0.45;
  const ringSize = Math.round(size * 0.75);
  const coreSize = Math.round(size * 0.44);
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
      <AnimatedView
        pointerEvents="none"
        style={{
          position: "absolute",
          width: ringSize,
          height: ringSize,
          borderRadius: ringSize / 2,
          backgroundColor: "rgba(14, 165, 233, 0.34)",
          opacity,
          transform: [{ scale }],
        }}
      />
      <View style={{ width: coreSize, height: coreSize, borderRadius: coreSize / 2, backgroundColor: color }} />
    </View>
  );
});

const SectorWorking = memo(function SectorWorking({ color, size, animate }: { color: string; size: number; animate: boolean }) {
  const [spin] = useState(() => (AnimatedApi?.Value ? new AnimatedApi.Value(0) : null));

  useEffect(() => {
    if (!AnimatedApi || !spin) return;
    if (!animate) {
      spin.stopAnimation();
      spin.setValue(0);
      return;
    }
    const loop = AnimatedApi.loop(
      AnimatedApi.timing(spin, { toValue: 1, duration: SECTOR_SPIN_MS, easing: linearEase, useNativeDriver: true }),
    );
    loop.start();
    return () => loop.stop();
  }, [animate, spin]);

  const rotate = spin && typeof spin.interpolate === "function" ? spin.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] }) : "0deg";
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
      <Svg width={size} height={size} viewBox="0 0 16 16" fill="none" style={{ position: "absolute" }}>
        <Circle cx="8" cy="8" r="6.2" stroke={color} strokeWidth="1.6" strokeOpacity={0.28} />
      </Svg>
      <AnimatedView style={{ width: size, height: size, transform: [{ rotate }] }}>
        <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
          <Path d="M8 1.8 A6.2 6.2 0 0 1 14.2 8" stroke={color} strokeWidth="1.9" strokeLinecap="round" />
          <Path d="M8 8 L8 3.6 A4.4 4.4 0 0 1 12.4 8 Z" fill={color} fillOpacity={0.9} />
        </Svg>
      </AnimatedView>
    </View>
  );
});

const ArcWorking = memo(function ArcWorking({ color, trackColor, size, animate }: { color: string; trackColor: string; size: number; animate: boolean }) {
  const [spin] = useState(() => (AnimatedApi?.Value ? new AnimatedApi.Value(0) : null));

  useEffect(() => {
    if (!AnimatedApi || !spin) return;
    if (!animate) {
      spin.stopAnimation();
      spin.setValue(0);
      return;
    }
    const loop = AnimatedApi.loop(
      AnimatedApi.timing(spin, { toValue: 1, duration: ARC_SPIN_MS, easing: linearEase, useNativeDriver: true }),
    );
    loop.start();
    return () => loop.stop();
  }, [animate, spin]);

  const rotate = spin && typeof spin.interpolate === "function" ? spin.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] }) : "0deg";
  const arcSize = Math.max(12, Math.round(size * 0.82));
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
      <AnimatedView style={{ width: arcSize, height: arcSize, transform: [{ rotate }] }}>
        <Svg width={arcSize} height={arcSize} viewBox="0 0 16 16" fill="none">
          <Circle cx="8" cy="8" r="6.2" stroke={trackColor} strokeWidth="1.9" />
          <Path d="M8 1.8 A6.2 6.2 0 0 1 14.2 8" stroke={color} strokeWidth="2.1" strokeLinecap="round" />
        </Svg>
      </AnimatedView>
    </View>
  );
});

const SparkWorking = memo(function SparkWorking({ color, size, animate }: { color: string; size: number; animate: boolean }) {
  const [breath] = useState(() => (AnimatedApi?.Value ? new AnimatedApi.Value(0) : null));

  useEffect(() => {
    if (!AnimatedApi || !breath) return;
    if (!animate) {
      breath.stopAnimation();
      breath.setValue(0.5);
      return;
    }
    const loop = AnimatedApi.loop(
      AnimatedApi.sequence([
        AnimatedApi.timing(breath, { toValue: 1, duration: SPARK_HALF_MS, easing: sinInOut, useNativeDriver: true }),
        AnimatedApi.timing(breath, { toValue: 0, duration: SPARK_HALF_MS, easing: sinInOut, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [animate, breath]);

  const canInterp = Boolean(breath && typeof breath.interpolate === "function");
  const scale = canInterp ? breath!.interpolate({ inputRange: [0, 1], outputRange: [0.84, 1.08] }) : 1;
  const rotate = canInterp ? breath!.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "45deg"] }) : "0deg";
  const opacity = canInterp ? breath!.interpolate({ inputRange: [0, 1], outputRange: [0.72, 1] }) : 0.9;
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
      <AnimatedView style={{ width: size, height: size, opacity, transform: [{ scale }, { rotate }] }}>
        <Svg width={size} height={size} viewBox="0 0 16 16" fill={color}>
          <Path d="M8 1.4L9.7 6.3L14.6 8L9.7 9.7L8 14.6L6.3 9.7L1.4 8L6.3 6.3Z" />
        </Svg>
      </AnimatedView>
    </View>
  );
});

/** Live agent status indicator glyph supporting all 6 selectable skins in Light & Dark themes. */
export const StatusIndicatorGlyph = memo(function StatusIndicatorGlyph({
  state, skin: skinOverride, palette: explicitPalette, compact = false, size = 16, animate = true,
}: { state: StatusIndicatorGlyphState; skin?: StatusIndicatorSkin; palette?: Palette; compact?: boolean; size?: number; animate?: boolean; }) {
  const p = useSafePalette(explicitPalette);
  const storedSkin = useSettings((s) => s.statusIndicatorSkin);
  const skin = normalizeStatusIndicatorSkin(skinOverride ?? storedSkin);
  const workingAnimated = useWorkingMotionEnabled(animate && state === "working");

  if (state === "offline") {
    return (
      <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
        <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: p.faint, opacity: 0.45 }} />
      </View>
    );
  }

  if (state === "error") {
    return (
      <View
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: p.errorContainer,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: p.errorBorder,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text style={{ color: p.error, fontFamily: fonts.bodyBold, fontSize: Math.max(9.5, size * 0.62), lineHeight: size - 2 }}>!</Text>
      </View>
    );
  }

  // ---- WORKING ----
  if (state === "working") {
    switch (skin) {
      case "radar":
        return <RadarWorking color={p.dark ? "#60A5FA" : "#3B82F6"} size={size} animate={workingAnimated} />;
      case "beacon":
        return <BeaconWorking color={p.dark ? "#38BDF8" : "#0EA5E9"} size={size} animate={workingAnimated} />;
      case "sector":
        return <SectorWorking color={p.dark ? "#FBBF24" : "#F59E0B"} size={size} animate={workingAnimated} />;
      case "arc":
        return (
          <ArcWorking
            color={p.dark ? "#38BDF8" : "#0284C7"}
            trackColor={p.dark ? "rgba(56, 189, 248, 0.22)" : "rgba(14, 165, 233, 0.22)"}
            size={size}
            animate={workingAnimated}
          />
        );
      case "spark":
        return <SparkWorking color={p.dark ? "#FBBF24" : "#D97706"} size={size} animate={workingAnimated} />;
      case "equalizer":
      default:
        return <EqualizerWorking color={p.dark ? "#60A5FA" : "#2563EB"} size={size} animate={workingAnimated} />;
    }
  }

  // ---- DONE ----
  if (state === "done") {
    switch (skin) {
      case "radar": {
        const col = p.dark ? "#34D399" : "#16A34A";
        return (
          <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
            <Circle cx="8" cy="8" r="6.2" stroke={col} strokeWidth="1.4" strokeOpacity={0.38} />
            <Path d="M5.1 8.2L7.1 10.2L11 5.9" stroke={col} strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" />
          </Svg>
        );
      }
      case "beacon": {
        const core = p.dark ? "#34D399" : "#16A34A";
        return (
          <View
            style={{
              width: size,
              height: size,
              borderRadius: size / 2,
              backgroundColor: p.dark ? "rgba(52, 211, 153, 0.16)" : "rgba(22, 163, 74, 0.14)",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <View style={{ width: 6.5, height: 6.5, borderRadius: 3.25, backgroundColor: core }} />
          </View>
        );
      }
      case "sector": {
        const col = p.dark ? "#818CF8" : "#5E6AD2";
        return (
          <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
            <Circle cx="8" cy="8" r="6.5" fill={col} />
            <Path d="M5.2 8.2L7.1 10.1L11.1 5.9" stroke="#FFFFFF" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </Svg>
        );
      }
      case "arc": {
        const fg = p.dark ? "#2DD4BF" : "#0D9488";
        const bg = p.dark ? "rgba(45, 212, 191, 0.16)" : "rgba(20, 184, 166, 0.15)";
        return (
          <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: bg, alignItems: "center", justifyContent: "center" }}>
            <CheckPathSvg size={Math.round(size * 0.58)} color={fg} />
          </View>
        );
      }
      case "spark": {
        const fg = p.dark ? "#F4F4F5" : "#18181B";
        const bg = p.dark ? "rgba(244, 244, 245, 0.10)" : "rgba(24, 24, 27, 0.08)";
        const border = p.dark ? "rgba(244, 244, 245, 0.32)" : "rgba(24, 24, 27, 0.28)";
        return (
          <View
            style={{
              width: size,
              height: size,
              borderRadius: size / 2,
              backgroundColor: bg,
              borderWidth: 1.2,
              borderColor: border,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <CheckPathSvg size={Math.round(size * 0.58)} color={fg} />
          </View>
        );
      }
      case "equalizer":
      default: {
        const fg = p.dark ? "#34D399" : "#16A34A";
        const bg = p.dark ? "rgba(52, 211, 153, 0.14)" : "rgba(22, 163, 74, 0.13)";
        const border = p.dark ? "rgba(52, 211, 153, 0.35)" : "rgba(22, 163, 74, 0.34)";
        return (
          <View
            style={{
              width: size,
              height: size,
              borderRadius: size / 2,
              backgroundColor: bg,
              borderWidth: 1,
              borderColor: border,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <CheckPathSvg size={Math.round(size * 0.58)} color={fg} />
          </View>
        );
      }
    }
  }

  // ---- BLOCKED ----
  if (state === "blocked") {
    switch (skin) {
      case "radar":
        return (
          <View
            style={{
              width: Math.max(14, size - 1),
              height: Math.max(14, size - 1),
              borderRadius: 5,
              backgroundColor: p.dark ? "rgba(251, 113, 133, 0.18)" : "rgba(244, 63, 94, 0.14)",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: p.dark ? "#FB7185" : "#E11D48", fontFamily: fonts.bodyBold, fontSize: 10, lineHeight: 12 }}>!</Text>
          </View>
        );
      case "beacon":
        return (
          <View
            style={{
              width: size,
              height: size,
              borderRadius: size / 2,
              backgroundColor: "rgba(245, 158, 11, 0.18)",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <View style={{ width: 6.5, height: 6.5, borderRadius: 3.25, backgroundColor: "#F59E0B" }} />
          </View>
        );
      case "sector": {
        const col = p.dark ? "#FB7185" : "#E11D48";
        return (
          <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
            <Circle cx="8" cy="8" r="6.5" fill={col} fillOpacity={0.16} stroke={col} strokeWidth="1.4" />
            <Path d="M8 4.8V8.6" stroke={col} strokeWidth="1.8" strokeLinecap="round" />
            <Circle cx="8" cy="11.2" r="1" fill={col} />
          </Svg>
        );
      }
      case "arc":
        return (
          <View
            style={{
              width: Math.max(14, size - 1),
              height: Math.max(14, size - 1),
              borderRadius: size / 2,
              backgroundColor: "rgba(245, 158, 11, 0.16)",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: p.dark ? "#FBBF24" : "#D97706", fontFamily: fonts.bodyBold, fontSize: 10, lineHeight: 12 }}>?</Text>
          </View>
        );
      case "spark":
        return (
          <View
            style={{
              width: Math.max(14, size - 1),
              height: Math.max(14, size - 1),
              borderRadius: size / 2,
              backgroundColor: "#F43F5E",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: "#FFFFFF", fontFamily: fonts.bodyBold, fontSize: 9.5, lineHeight: 11 }}>!</Text>
          </View>
        );
      case "equalizer":
      default: {
        const fg = p.dark ? "#FB7185" : "#E11D48";
        if (compact) {
          return (
            <View
              style={{
                width: Math.max(15, size - 1),
                height: Math.max(15, size - 1),
                borderRadius: size / 2,
                backgroundColor: "rgba(244, 63, 94, 0.13)",
                borderWidth: 1,
                borderColor: "rgba(244, 63, 94, 0.30)",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text style={{ color: fg, fontFamily: fonts.bodyBold, fontSize: 9.5, lineHeight: 11 }}>!</Text>
            </View>
          );
        }
        return (
          <View
            style={{
              paddingHorizontal: 6,
              height: 17,
              borderRadius: radius.pill,
              backgroundColor: "rgba(244, 63, 94, 0.13)",
              borderWidth: 1,
              borderColor: "rgba(244, 63, 94, 0.30)",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: fg, fontFamily: fonts.bodyBold, fontSize: 9.5, lineHeight: 12 }}>待确认</Text>
          </View>
        );
      }
    }
  }

  // ---- IDLE ----
  switch (skin) {
    case "beacon":
      return (
        <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
          <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: p.faint, opacity: 0.38 }} />
        </View>
      );
    case "sector":
      return (
        <Svg width={Math.max(13, size - 2)} height={Math.max(13, size - 2)} viewBox="0 0 16 16" fill="none">
          <Circle cx="8" cy="8" r="5.6" stroke={p.faint} strokeWidth="1.4" strokeDasharray="2.4 2.2" opacity={0.65} />
        </Svg>
      );
    case "arc":
      return (
        <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
          <View style={{ width: 8, height: 8, borderRadius: 4, borderWidth: 1.3, borderColor: p.faint, opacity: 0.45 }} />
        </View>
      );
    case "radar":
      return (
        <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
          <View style={{ width: 9, height: 9, borderRadius: 4.5, borderWidth: 1.4, borderColor: p.faint, opacity: 0.55 }} />
        </View>
      );
    case "spark":
    case "equalizer":
    default:
      return (
        <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
          <View style={{ width: 9, height: 9, borderRadius: 4.5, borderWidth: 1.3, borderColor: p.faint, opacity: 0.45 }} />
        </View>
      );
  }
});

/** Nameless 4-glyph live visual preview strip (`working`, `done`, `blocked`, `idle`). */
export const StatusIndicatorSkinPreviewStrip = memo(function StatusIndicatorSkinPreviewStrip({
  skin,
  palette,
  compact = false,
  size = 16,
}: {
  skin: StatusIndicatorSkin;
  palette?: Palette;
  compact?: boolean;
  size?: number;
}) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: compact ? 7 : 11 }}>
      {PREVIEW_STATES.map((st) => (
        <StatusIndicatorGlyph key={st} state={st} skin={skin} palette={palette} compact={compact} size={size} />
      ))}
    </View>
  );
});

/**
 * Swipe-down 3×2 nameless visual-only status skin picker sheet.
 * Displays ONLY the 4 live visual glyphs per selectable skin card — ZERO visible scheme names.
 */
export const StatusIndicatorSkinPickerSheet = memo(function StatusIndicatorSkinPickerSheet({
  visible,
  onDismiss,
  onSelectSkin,
}: {
  visible: boolean;
  onDismiss: () => void;
  onSelectSkin?: (skin: StatusIndicatorSkin) => void;
}) {
  const p = useSafePalette();
  const activeSkin = normalizeStatusIndicatorSkin(useSettings((s) => s.statusIndicatorSkin));
  const setSettings = useSettings((s) => s.set);
  if (!visible) return null;
  const PocketSheet = (require("./pocket") as { PocketSheet: typeof PocketSheetType }).PocketSheet;

  return (
    <PocketSheet visible={visible} onDismiss={onDismiss} title="状态样式" maxHeight="68%">
      <View
        accessibilityRole="radiogroup"
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          justifyContent: "space-between",
          rowGap: space.md,
          paddingBottom: space.md,
        }}
      >
        {STATUS_INDICATOR_SKINS.map((skinId, idx) => {
          const selected = skinId === activeSkin;
          return (
            <Pressable
              key={skinId}
              accessibilityRole="radio"
              accessibilityState={{ selected }}
              accessibilityLabel={`状态样式 ${idx + 1}`}
              onPress={() => {
                triggerCommitHaptic(false);
                setSettings({ statusIndicatorSkin: skinId });
                if (onSelectSkin) {
                  onSelectSkin(skinId);
                } else {
                  void import("../lib/assistant")
                    .then((m) => m.pushGlobalAppearanceSettings({ statusIndicatorSkin: skinId }))
                    .catch(() => undefined);
                }
                onDismiss();
              }}
              style={({ pressed }) => ({
                width: "48%",
                minHeight: 68,
                paddingHorizontal: space.md,
                paddingVertical: space.md,
                borderRadius: radius.card,
                backgroundColor: selected ? p.accentContainer : pressed ? p.surface3 : p.surface2,
                borderWidth: selected ? 1.5 : StyleSheet.hairlineWidth,
                borderColor: selected ? p.primary : p.divider,
                alignItems: "center",
                justifyContent: "center",
              })}
            >
              <StatusIndicatorSkinPreviewStrip skin={skinId} compact size={16} />
            </Pressable>
          );
        })}
      </View>
    </PocketSheet>
  );
});
