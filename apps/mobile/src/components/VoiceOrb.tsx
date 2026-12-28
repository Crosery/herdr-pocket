/** A fixed portrait for every call state. Only the face and the audio meter can move. */
import { memo, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AppState, Image, View, type ImageSourcePropType } from "react-native";
import { useIsFocused } from "expo-router";
import Animated, {
  FadeIn,
  FadeOut,
  useAnimatedStyle,
  useFrameCallback,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";
import { callLevel, type CallPhase } from "../lib/voice";
import { useReducedMotionFlag } from "../theme/pocketMotion";
import { PocketAnimatedSticker } from "./PocketAnimatedSticker";

function watchAppState(onChange: () => void) {
  const sub = AppState.addEventListener("change", onChange);
  return () => sub.remove();
}
const isActive = () => AppState.currentState === "active";

function useMotionVisible() {
  const focused = useIsFocused();
  const reduced = useReducedMotionFlag();
  const active = useSyncExternalStore(watchAppState, isActive, isActive);
  return active && focused && !reduced;
}

const TAU = Math.PI * 2;
const PORTRAIT = require("../../assets/mascot/default.png");

/**
 * One short loop of her face per call state. All of them start from PORTRAIT,
 * so the framing never changes and a crossfade between two states doesn't jump.
 */
const FACES: Record<CallPhase, ImageSourcePropType> = {
  connecting: require("../../assets/mascot/call/connecting.webp"),
  idle: require("../../assets/mascot/call/idle.webp"),
  listening: require("../../assets/mascot/call/listening.webp"),
  thinking: require("../../assets/mascot/call/thinking.webp"),
  speaking: require("../../assets/mascot/call/speaking.webp"),
  muted: require("../../assets/mascot/call/muted.webp"),
};

/**
 * Follows `value`, but a new value has to last `settle` ms before it shows and
 * each shown value stays at least `hold` ms: the pause between two sentences
 * shouldn't flash another face.
 */
function useSteady<T>(value: T, settle: number, hold: number) {
  const [shown, setShown] = useState({ value, transitioned: false });
  const since = useRef(0);
  useEffect(() => {
    if (value === shown.value) return;
    const wait = Math.max(settle, hold - (Date.now() - since.current));
    const t = setTimeout(() => {
      since.current = Date.now();
      setShown({ value, transitioned: true });
    }, wait);
    return () => clearTimeout(t);
  }, [value, shown, settle, hold]);
  return shown;
}

/** No surrounding geometry. Unmount the decoder and the debounce timer when invisible. */
export const CallFace = memo(function CallFace({ phase, size }: { phase: CallPhase; size: number }) {
  const visible = useMotionVisible();
  return (
    <View style={{ width: size, height: size, overflow: "hidden", borderRadius: size / 2 }}>
      <Image source={PORTRAIT} resizeMode="cover" style={{ position: "absolute", width: size, height: size }} />
      {visible ? <LivingFace phase={phase} size={size} /> : null}
    </View>
  );
});

function LivingFace({ phase, size }: { phase: CallPhase; size: number }) {
  const { value: face, transitioned } = useSteady(phase, 250, 700);
  return (
    <Animated.View
      key={face}
      entering={transitioned ? FadeIn.duration(140) : undefined}
      exiting={FadeOut.duration(140)}
      style={{ width: size, height: size }}
    >
      <PocketAnimatedSticker source={FACES[face]} resizeMode="cover" style={{ width: size, height: size }} />
    </Animated.View>
  );
}

const BARS = [0, 1, 2, 3, 4] as const;
export const LevelBars = memo(function LevelBars({ active, color }: { active: boolean; color: string }) {
  const live = useMotionVisible();
  return (
    <View
      style={{ flexDirection: "row", alignItems: "flex-end", gap: 3.5, height: 22 }}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {live && active ? (
        <LiveMeter color={color} />
      ) : (
        BARS.map((i) => (
          <View
            key={i}
            style={{
              width: 4.5,
              borderRadius: 3,
              backgroundColor: color,
              height: 5 + i * 1.6,
              opacity: 0.35 + 0.13 * i,
            }}
          />
        ))
      )}
    </View>
  );
});

function LiveMeter({ color }: { color: string }) {
  const clock = useSharedValue(0);
  const energy = useSharedValue(0);
  useFrameCallback((frame) => {
    "worklet";
    const dt = Math.min((frame.timeSincePreviousFrame ?? 16) / 1000, 0.05);
    clock.value = (clock.value + dt * 9) % (TAU * 100);
    const want = callLevel.value;
    energy.value += (want - energy.value) * Math.min(1, dt * (want > energy.value ? 18 : 7));
  });

  return (
    <>
      {BARS.map((i) => (
        <MeterBar key={i} i={i} clock={clock} energy={energy} color={color} />
      ))}
    </>
  );
}

function MeterBar({
  i,
  color,
  clock,
  energy,
}: {
  i: number;
  color: string;
  clock: SharedValue<number>;
  energy: SharedValue<number>;
}) {
  const style = useAnimatedStyle(() => {
    const rest = 5 + i * 1.6;
    const full = 9 + i * 3.2;
    const wiggle = 0.6 + 0.4 * Math.sin(clock.value * (0.8 + i * 0.23) + i * 1.3);
    const lift = Math.min(1, energy.value * 1.6) * wiggle;
    return { height: rest + (full - rest) * lift + 2 * lift, opacity: 0.55 + 0.11 * i };
  });
  return <Animated.View style={[{ width: 4.5, borderRadius: 3, backgroundColor: color }, style]} />;
}
