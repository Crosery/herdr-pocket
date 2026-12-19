/**
 * Pure React Native Reanimated + SVG 2.5D multi-layer dynamic avatar renderer
 * on a strict `#FFFFFF` pure white background (zero new native Expo dependencies).
 *
 * Drives breathing, natural asymmetric blinking, touch-follow gaze clipped cleanly
 * inside ocular bounds, 2.5D depth parallax, spring-damper ear/hair bounce, and
 * tap-hop feedback on the UI thread, pausing cleanly on background/blur/reduced-motion.
 */
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import {
  AccessibilityInfo,
  AppState,
  Image,
  Pressable,
  View,
  type GestureResponderEvent,
} from "react-native";
import Animated, {
  Easing,
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withSpring,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import Svg, { Circle } from "react-native-svg";
import * as Haptics from "expo-haptics";
import { useIsFocused } from "expo-router";
import type { LiveAvatarRigConfigV1 } from "@herdr-pocket/protocol";
import {
  MOBILE_LIVE_AVATAR_ASSETS,
  resolveMobileLiveAvatarPreset,
  type MobileLiveAvatarLayerSpec,
} from "../lib/liveAvatarPresets";
import type { MobileCompanionMood } from "../lib/mobileCompanion";
import { usePalette } from "../theme/theme";

const LIVE_BG_WHITE = "#FFFFFF";
const BREATH_HALF_PERIOD_MS = 1650;
const BLINK_WAIT_MS = 3200;
const BLINK_CLOSE_MS = 70;
const BLINK_OPEN_MS = 120;

interface LiveLayerProps {
  layer: MobileLiveAvatarLayerSpec;
  size: number;
  rig: LiveAvatarRigConfigV1;
  mood: MobileCompanionMood;
  breath: SharedValue<number>;
  blink: SharedValue<number>;
  headX: SharedValue<number>;
  headY: SharedValue<number>;
  gazeX: SharedValue<number>;
  gazeY: SharedValue<number>;
  hopY: SharedValue<number>;
  hairLagX: SharedValue<number>;
  earBounce: SharedValue<number>;
}

const AnimatedLayerItem = memo(function AnimatedLayerItem({
  layer,
  size,
  rig,
  mood,
  breath,
  blink,
  headX,
  headY,
  gazeX,
  gazeY,
  hopY,
  hairLagX,
  earBounce,
}: LiveLayerProps) {
  const source = MOBILE_LIVE_AVATAR_ASSETS[layer.asset];
  const [rx, ry, rw, rh] = layer.rect;
  const isBody = layer.role === "body_collar";
  const isFrontHair = layer.role === "front_hair";
  const isBackHair = layer.role === "back_hair";
  const isEarL = layer.role === "ear_l";
  const isEarR = layer.role === "ear_r";
  const isSclera = layer.role === "eye_l_sclera" || layer.role === "eye_r_sclera";
  const isIris = layer.role === "eye_l_iris" || layer.role === "eye_r_iris";
  const isHighlight = layer.role === "eye_l_highlight" || layer.role === "eye_r_highlight";
  const isLashes = layer.role === "eye_l_lashes" || layer.role === "eye_r_lashes";
  const isSmileEye = layer.role === "eye_smile";
  const isStarryEye = layer.role === "eye_starry";

  const happyEye = mood === "happy" || mood === "greeting" || rig.appearance.defaultExpression === "happy";
  const starryEye = rig.appearance.defaultExpression === "starry" || mood === "alert";
  const winkLeft = rig.appearance.defaultExpression === "wink" && mood === "idle" && layer.eyeSide === "L";

  let visible = true;
  if (layer.role === "accessory") {
    visible = Boolean(layer.accessoryId && rig.appearance.accessories.includes(layer.accessoryId));
  } else if (isSmileEye) {
    visible = happyEye;
  } else if (layer.role === "eye_closed") {
    visible = false;
  } else if (isStarryEye) {
    visible = starryEye && !happyEye;
  } else if (isSclera || isIris || isHighlight || isLashes) {
    visible = !happyEye && !winkLeft;
  } else if (layer.role === "mouth_open") {
    visible = happyEye;
  } else if (layer.role === "mouth_o") {
    visible = !happyEye && (mood === "thinking" || mood === "alert" || mood === "searching");
  } else if (layer.role === "mouth_closed") {
    visible = !happyEye && mood !== "thinking" && mood !== "alert" && mood !== "searching";
  } else if (layer.role === "mouth_smile") {
    visible = false;
  }

  const depthFactor = 0.45 + layer.depth * 0.9;
  const animStyle = useAnimatedStyle(() => {
    const px = headX.value * size * 0.04 * depthFactor;
    const py = headY.value * size * 0.028 * depthFactor;
    const bobY = (breath.value * 0.011 + hopY.value * 0.036) * size * (isBody ? 0.5 : 1);
    const swayX = isFrontHair
      ? hairLagX.value * size * 0.018
      : isBackHair
        ? hairLagX.value * size * 0.026
        : 0;
    const gx = isIris ? gazeX.value * size * 0.022 : isHighlight ? gazeX.value * size * 0.026 : 0;
    const gy = isIris ? gazeY.value * size * 0.016 : isHighlight ? gazeY.value * size * 0.019 : 0;
    const rotDeg = isBody
      ? headX.value * 1.2
      : isEarL
        ? headX.value * 4.5 - earBounce.value * 8
        : isEarR
          ? headX.value * 4.5 + earBounce.value * 8
          : headX.value * 4.8;
    const scaleY = isSclera || isIris || isHighlight ? Math.max(0.08, blink.value) : 1;

    return {
      transform: [
        { translateX: px + swayX + gx },
        { translateY: py + bobY + gy },
        { rotate: `${rotDeg}deg` },
        { scaleY },
      ],
    };
  }, [depthFactor, isBackHair, isBody, isEarL, isEarR, isFrontHair, isHighlight, isIris, isSclera, size]);

  if (!visible || !source) return null;

  const tintHex =
    layer.tintGroup === "hair"
      ? rig.appearance.hairTintHex
      : layer.tintGroup === "iris"
        ? rig.appearance.irisTintHex
        : null;

  return (
    <Animated.View
      pointerEvents="none"
      style={[
        {
          position: "absolute",
          left: rx * size,
          top: ry * size,
          width: rw * size,
          height: rh * size,
          overflow: isIris || isHighlight ? "hidden" : "visible",
        },
        animStyle,
      ]}
    >
      <Image
        source={source}
        resizeMode="stretch"
        fadeDuration={0}
        style={{ width: "100%", height: "100%" }}
      />
      {tintHex && layer.tintGroup === "iris" ? (
        <Svg
          pointerEvents="none"
          width={rw * size}
          height={rh * size}
          style={{ position: "absolute", left: 0, top: 0 }}
        >
          <Circle
            cx={(rw * size) / 2}
            cy={(rh * size) / 2}
            r={Math.min(rw, rh) * size * 0.4}
            fill={tintHex}
            fillOpacity={0.32}
          />
        </Svg>
      ) : null}
    </Animated.View>
  );
});

export const LiveDynamicAvatar = memo(function LiveDynamicAvatar({
  rig,
  size = 64,
  mood = "idle",
  busy = false,
  staticOnly = false,
  interactive = true,
  shape = "circle",
  onPress,
  accessibilityLabel,
}: {
  rig: LiveAvatarRigConfigV1;
  size?: number;
  mood?: MobileCompanionMood;
  busy?: boolean;
  staticOnly?: boolean;
  interactive?: boolean;
  shape?: "circle" | "rounded";
  onPress?: () => void;
  accessibilityLabel?: string;
}) {
  const p = usePalette();
  const isFocused = useIsFocused();
  const [appActive, setAppActive] = useState(() => AppState.currentState === "active");
  const [reducedMotion, setReducedMotion] = useState(false);

  const manifest = useMemo(() => resolveMobileLiveAvatarPreset(rig.presetId), [rig.presetId]);
  const sortedLayers = useMemo(
    () => [...manifest.layers].sort((a, b) => a.z - b.z),
    [manifest.layers],
  );

  const breath = useSharedValue(0);
  const blink = useSharedValue(1);
  const headX = useSharedValue(0);
  const headY = useSharedValue(0);
  const gazeX = useSharedValue(0);
  const gazeY = useSharedValue(0);
  const hopY = useSharedValue(0);
  const hairLagX = useSharedValue(0);
  const earBounce = useSharedValue(0);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (next) => setAppActive(next === "active"));
    let mounted = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((v) => {
        if (mounted) setReducedMotion(Boolean(v));
      })
      .catch(() => undefined);
    const mSub = AccessibilityInfo.addEventListener("reduceMotionChanged", (v) =>
      setReducedMotion(Boolean(v)),
    );
    return () => {
      mounted = false;
      sub.remove();
      mSub.remove();
    };
  }, []);

  const canAnimate = !staticOnly && appActive && isFocused && !reducedMotion;

  useEffect(() => {
    if (!canAnimate || !rig.motion.autoBreath) {
      cancelAnimation(breath);
      breath.value = 0;
      return;
    }
    breath.value = withRepeat(
      withSequence(
        withTiming(1, { duration: BREATH_HALF_PERIOD_MS, easing: Easing.inOut(Easing.sin) }),
        withTiming(-1, { duration: BREATH_HALF_PERIOD_MS, easing: Easing.inOut(Easing.sin) }),
      ),
      -1,
      false,
    );
    return () => cancelAnimation(breath);
  }, [breath, canAnimate, rig.motion.autoBreath]);

  useEffect(() => {
    if (!canAnimate || !rig.motion.autoBlink) {
      cancelAnimation(blink);
      blink.value = 1;
      return;
    }
    blink.value = withRepeat(
      withSequence(
        withDelay(BLINK_WAIT_MS, withTiming(0.08, { duration: BLINK_CLOSE_MS })),
        withTiming(1, { duration: BLINK_OPEN_MS }),
      ),
      -1,
      false,
    );
    return () => cancelAnimation(blink);
  }, [blink, canAnimate, rig.motion.autoBlink]);

  const applyTouchGaze = useCallback(
    (e: GestureResponderEvent) => {
      if (!canAnimate || !interactive || !rig.motion.pointerFollow) return;
      const { locationX, locationY } = e.nativeEvent;
      const nx = Math.max(-1, Math.min(1, (locationX / Math.max(1, size) - 0.5) * 2));
      const ny = Math.max(-1, Math.min(1, (locationY / Math.max(1, size) - 0.5) * 2));
      const phys = Math.max(0.2, rig.motion.physicsStrength);
      headX.value = withSpring(nx * 0.75, { damping: 14, stiffness: 140 });
      headY.value = withSpring(ny * 0.65, { damping: 14, stiffness: 140 });
      gazeX.value = withSpring(nx, { damping: 18, stiffness: 220 });
      gazeY.value = withSpring(ny, { damping: 18, stiffness: 220 });
      hairLagX.value = withSpring(-nx * 0.6 * phys, { damping: 9, stiffness: 90 });
      earBounce.value = withSpring(nx * 0.5 * phys, { damping: 10, stiffness: 120 });
    },
    [canAnimate, earBounce, gazeX, gazeY, hairLagX, headX, headY, interactive, rig.motion.physicsStrength, rig.motion.pointerFollow, size],
  );

  const resetGaze = useCallback(() => {
    headX.value = withSpring(0, { damping: 14, stiffness: 120 });
    headY.value = withSpring(0, { damping: 14, stiffness: 120 });
    gazeX.value = withSpring(0, { damping: 16, stiffness: 180 });
    gazeY.value = withSpring(0, { damping: 16, stiffness: 180 });
    hairLagX.value = withSpring(0, { damping: 9, stiffness: 85 });
    earBounce.value = withSpring(0, { damping: 10, stiffness: 110 });
  }, [earBounce, gazeX, gazeY, hairLagX, headX, headY]);

  const triggerHop = useCallback(() => {
    if (canAnimate) {
      Haptics.selectionAsync().catch(() => undefined);
      const phys = Math.max(0.3, rig.motion.physicsStrength);
      hopY.value = withSequence(
        withTiming(-1, { duration: 95 }),
        withSpring(0, { damping: 9, stiffness: 210 }),
      );
      earBounce.value = withSequence(
        withTiming(1.1 * phys, { duration: 100 }),
        withSpring(0, { damping: 8, stiffness: 160 }),
      );
    }
    onPress?.();
  }, [canAnimate, earBounce, hopY, onPress, rig.motion.physicsStrength]);

  const radiusPx = shape === "circle" ? size / 2 : Math.round(size * 0.16);
  const scale = rig.appearance.scale ?? 1;
  const offsetX = (rig.appearance.offsetX ?? 0) * size;
  const offsetY = (rig.appearance.offsetY ?? 0) * size;

  const content = (
    <View
      testID="mobile-live-dynamic-avatar"
      onTouchStart={applyTouchGaze}
      onTouchMove={applyTouchGaze}
      onTouchEnd={resetGaze}
      style={{
        width: size,
        height: size,
        borderRadius: radiusPx,
        backgroundColor: LIVE_BG_WHITE,
        borderWidth: busy ? 1.5 : 1,
        borderColor: busy ? p.primary : p.divider,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          width: size,
          height: size,
          backgroundColor: LIVE_BG_WHITE,
          transform: [{ translateX: offsetX }, { translateY: offsetY }, { scale }],
        }}
      >
        {sortedLayers.map((layer) => (
          <AnimatedLayerItem
            key={layer.id}
            layer={layer}
            size={size}
            rig={rig}
            mood={mood}
            breath={breath}
            blink={blink}
            headX={headX}
            headY={headY}
            gazeX={gazeX}
            gazeY={gazeY}
            hopY={hopY}
            hairLagX={hairLagX}
            earBounce={earBounce}
          />
        ))}
      </View>
    </View>
  );

  if (!onPress) return content;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? "动态助理形象，点按切换或编辑"}
      onPress={triggerHop}
      hitSlop={6}
    >
      {content}
    </Pressable>
  );
});
