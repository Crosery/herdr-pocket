/**
 * Living Dynamic Mobile Companion portrait + swipe-down character picker sheet.
 *
 * - Supports all 8 curated characters (阿墨/绵绵/团子/云朵/小黑/柴宝/阿狐/滚滚) with
 *   real Google Flow Veo animated `.webp` clips and crisp static posters.
 * - Auto-pauses animated WebP playback cleanly to a static poster on app background,
 *   screen blur, reduced-motion, active typing/scrolling, or quiet idle (0% idle jank).
 * - Uses native-driver `Animated` springs (`useNativeDriver: true`) on mood transitions & taps.
 * - Zero bottom-right green status dot and zero emojis.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AccessibilityInfo,
  Animated,
  AppState,
  Image,
  Pressable,
  StyleSheet,
  View,
  type ImageSourcePropType,
} from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { useIsFocused } from "expo-router";
import {
  MOBILE_COMPANION_CHARACTERS,
  MOBILE_COMPANION_MOOD_META,
  resolveMobileCompanionCharacter,
  shouldPlayCompanionMotion,
  type MobileCompanionCharacterId,
  type MobileCompanionMood,
} from "../lib/mobileCompanion";
import { useSettings } from "../lib/store";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";
import { PocketSheet } from "./pocket";

const POSTER_ASSETS = {
  xiaoyangInk: require("../../assets/companions/posters/xiaoyang-ink.webp"),
  xiaoyangWave: require("../../assets/companions/posters/xiaoyang-ink-pocket-wave.webp"),
  xiaoyangPeek: require("../../assets/companions/posters/xiaoyang-ink-pocket-peek.webp"),
  xiaoyangCheer: require("../../assets/companions/posters/xiaoyang-ink-pocket-cheer.webp"),
  xiaoyangBrowser: require("../../assets/companions/posters/xiaoyang-ink-browser.webp"),
  xiaoyangWorkbench: require("../../assets/companions/posters/xiaoyang-ink-workbench.webp"),
  xiaoyangCalendar: require("../../assets/companions/posters/xiaoyang-ink-calendar.webp"),
  xiaoyangTelemetry: require("../../assets/companions/posters/xiaoyang-ink-telemetry.webp"),
  xiaoyangCommand: require("../../assets/companions/posters/xiaoyang-ink-command.webp"),
  xiaoyangSleepy: require("../../assets/mascot/sleepy.png"),
  colorDefault: require("../../assets/companions/color-xiaoyang/default.webp"),
  colorHello: require("../../assets/companions/color-xiaoyang/hello.webp"),
  colorYay: require("../../assets/companions/color-xiaoyang/yay.webp"),
  colorWaiting: require("../../assets/companions/color-xiaoyang/waiting.webp"),
  colorSleepy: require("../../assets/companions/color-xiaoyang/sleepy.webp"),
  colorWorking: require("../../assets/companions/color-xiaoyang/working-still.webp"),
  kuroCat: require("../../assets/companions/posters/kuro-cat.webp"),
  shibaDev: require("../../assets/companions/posters/shiba-dev.webp"),
  foxArchitect: require("../../assets/companions/posters/fox-architect.webp"),
  pandaOps: require("../../assets/companions/posters/panda-ops.webp"),
} as const;

const XIAOYANG_INK_MOTION: Partial<Record<MobileCompanionMood, ImageSourcePropType>> = {
  idle: require("../../assets/companions/motion/xiaoyang-ink/idle.webp"),
  greeting: require("../../assets/companions/motion/xiaoyang-ink/greeting.webp"),
  happy: require("../../assets/companions/motion/xiaoyang-ink/happy.webp"),
  curious: require("../../assets/companions/motion/xiaoyang-ink/listening.webp"),
  listening: require("../../assets/companions/motion/xiaoyang-ink/listening.webp"),
  thinking: require("../../assets/companions/motion/xiaoyang-ink/thinking.webp"),
  searching: require("../../assets/companions/motion/xiaoyang-ink/searching.webp"),
  coding: require("../../assets/companions/motion/xiaoyang-ink/coding.webp"),
  schedule: require("../../assets/companions/motion/xiaoyang-ink/schedule.webp"),
  telemetry: require("../../assets/companions/motion/xiaoyang-ink/searching.webp"),
  alert: require("../../assets/companions/motion/xiaoyang-ink/alert.webp"),
  sleepy: require("../../assets/companions/motion/xiaoyang-ink/sleepy.webp"),
};

const XIAOYANG_COLOR_MOTION: Partial<Record<MobileCompanionMood, ImageSourcePropType>> = {
  idle: require("../../assets/companions/motion/xiaoyang-color/idle.webp"),
  greeting: require("../../assets/companions/motion/xiaoyang-color/happy.webp"),
  happy: require("../../assets/companions/motion/xiaoyang-color/happy.webp"),
  curious: require("../../assets/companions/motion/xiaoyang-color/idle.webp"),
  listening: require("../../assets/companions/motion/xiaoyang-color/idle.webp"),
  thinking: require("../../assets/companions/motion/xiaoyang-color/thinking.webp"),
  searching: require("../../assets/companions/motion/xiaoyang-color/thinking.webp"),
  coding: require("../../assets/companions/motion/xiaoyang-color/thinking.webp"),
  schedule: require("../../assets/companions/motion/xiaoyang-color/thinking.webp"),
  telemetry: require("../../assets/companions/motion/xiaoyang-color/thinking.webp"),
  alert: require("../../assets/companions/motion/xiaoyang-color/thinking.webp"),
  sleepy: require("../../assets/companions/motion/xiaoyang-color/idle.webp"),
};

const KURO_CAT_MOTION: Partial<Record<MobileCompanionMood, ImageSourcePropType>> = {
  idle: require("../../assets/companions/motion/kuro-cat/idle.webp"),
  happy: require("../../assets/companions/motion/kuro-cat/happy.webp"),
  greeting: require("../../assets/companions/motion/kuro-cat/happy.webp"),
  thinking: require("../../assets/companions/motion/kuro-cat/thinking.webp"),
  searching: require("../../assets/companions/motion/kuro-cat/thinking.webp"),
  coding: require("../../assets/companions/motion/kuro-cat/thinking.webp"),
  schedule: require("../../assets/companions/motion/kuro-cat/thinking.webp"),
  telemetry: require("../../assets/companions/motion/kuro-cat/thinking.webp"),
  alert: require("../../assets/companions/motion/kuro-cat/thinking.webp"),
};

const SHIBA_DEV_MOTION: Partial<Record<MobileCompanionMood, ImageSourcePropType>> = {
  idle: require("../../assets/companions/motion/shiba-dev/idle.webp"),
  happy: require("../../assets/companions/motion/shiba-dev/happy.webp"),
  greeting: require("../../assets/companions/motion/shiba-dev/happy.webp"),
  thinking: require("../../assets/companions/motion/shiba-dev/thinking.webp"),
  searching: require("../../assets/companions/motion/shiba-dev/thinking.webp"),
  coding: require("../../assets/companions/motion/shiba-dev/thinking.webp"),
  schedule: require("../../assets/companions/motion/shiba-dev/thinking.webp"),
  telemetry: require("../../assets/companions/motion/shiba-dev/thinking.webp"),
  alert: require("../../assets/companions/motion/shiba-dev/thinking.webp"),
};

const FOX_ARCHITECT_MOTION: Partial<Record<MobileCompanionMood, ImageSourcePropType>> = {
  idle: require("../../assets/companions/motion/fox-architect/idle.webp"),
  happy: require("../../assets/companions/motion/fox-architect/happy.webp"),
  greeting: require("../../assets/companions/motion/fox-architect/happy.webp"),
  thinking: require("../../assets/companions/motion/fox-architect/thinking.webp"),
  searching: require("../../assets/companions/motion/fox-architect/thinking.webp"),
  coding: require("../../assets/companions/motion/fox-architect/thinking.webp"),
  schedule: require("../../assets/companions/motion/fox-architect/thinking.webp"),
  telemetry: require("../../assets/companions/motion/fox-architect/thinking.webp"),
  alert: require("../../assets/companions/motion/fox-architect/thinking.webp"),
};

const PANDA_OPS_MOTION: Partial<Record<MobileCompanionMood, ImageSourcePropType>> = {
  idle: require("../../assets/companions/motion/panda-ops/idle.webp"),
  happy: require("../../assets/companions/motion/panda-ops/happy.webp"),
  greeting: require("../../assets/companions/motion/panda-ops/happy.webp"),
  thinking: require("../../assets/companions/motion/panda-ops/thinking.webp"),
  searching: require("../../assets/companions/motion/panda-ops/thinking.webp"),
  coding: require("../../assets/companions/motion/panda-ops/thinking.webp"),
  schedule: require("../../assets/companions/motion/panda-ops/thinking.webp"),
  telemetry: require("../../assets/companions/motion/panda-ops/thinking.webp"),
  alert: require("../../assets/companions/motion/panda-ops/thinking.webp"),
};

function resolveStaticPoster(characterId: MobileCompanionCharacterId, mood: MobileCompanionMood): ImageSourcePropType {
  if (characterId === "xiaoyang" || characterId === "xiaoyang-ink") {
    switch (mood) {
      case "greeting":
        return POSTER_ASSETS.xiaoyangWave;
      case "happy":
        return POSTER_ASSETS.xiaoyangCheer;
      case "curious":
        return POSTER_ASSETS.xiaoyangPeek;
      case "searching":
        return POSTER_ASSETS.xiaoyangBrowser;
      case "coding":
        return POSTER_ASSETS.xiaoyangWorkbench;
      case "schedule":
        return POSTER_ASSETS.xiaoyangCalendar;
      case "telemetry":
        return POSTER_ASSETS.xiaoyangTelemetry;
      case "alert":
        return POSTER_ASSETS.xiaoyangCommand;
      case "sleepy":
        return POSTER_ASSETS.xiaoyangSleepy;
      default:
        return POSTER_ASSETS.xiaoyangInk;
    }
  }
  if (characterId === "xiaoyang-pocket") {
    if (mood === "happy" || mood === "coding") return POSTER_ASSETS.xiaoyangCheer;
    if (mood === "greeting" || mood === "schedule" || mood === "alert") return POSTER_ASSETS.xiaoyangWave;
    if (mood === "sleepy") return POSTER_ASSETS.xiaoyangSleepy;
    return POSTER_ASSETS.xiaoyangPeek;
  }
  if (characterId === "xiaoyang-color") {
    switch (mood) {
      case "greeting":
      case "curious":
        return POSTER_ASSETS.colorHello;
      case "happy":
        return POSTER_ASSETS.colorYay;
      case "thinking":
      case "searching":
      case "coding":
      case "telemetry":
        return POSTER_ASSETS.colorWorking;
      case "alert":
        return POSTER_ASSETS.colorWaiting;
      case "sleepy":
        return POSTER_ASSETS.colorSleepy;
      default:
        return POSTER_ASSETS.colorDefault;
    }
  }
  if (characterId === "kuro-cat") return POSTER_ASSETS.kuroCat;
  if (characterId === "shiba-dev") return POSTER_ASSETS.shibaDev;
  if (characterId === "fox-architect") return POSTER_ASSETS.foxArchitect;
  return POSTER_ASSETS.pandaOps;
}

function resolveMotionClip(characterId: MobileCompanionCharacterId, mood: MobileCompanionMood): ImageSourcePropType | null {
  if (characterId === "xiaoyang" || characterId === "xiaoyang-ink" || characterId === "xiaoyang-pocket") {
    return XIAOYANG_INK_MOTION[mood] ?? XIAOYANG_INK_MOTION.idle ?? null;
  }
  if (characterId === "xiaoyang-color") {
    return XIAOYANG_COLOR_MOTION[mood] ?? XIAOYANG_COLOR_MOTION.idle ?? null;
  }
  if (characterId === "kuro-cat") {
    return KURO_CAT_MOTION[mood] ?? KURO_CAT_MOTION.idle ?? null;
  }
  if (characterId === "shiba-dev") {
    return SHIBA_DEV_MOTION[mood] ?? SHIBA_DEV_MOTION.idle ?? null;
  }
  if (characterId === "fox-architect") {
    return FOX_ARCHITECT_MOTION[mood] ?? FOX_ARCHITECT_MOTION.idle ?? null;
  }
  if (characterId === "panda-ops") {
    return PANDA_OPS_MOTION[mood] ?? PANDA_OPS_MOTION.idle ?? null;
  }
  return null;
}

export const MobileLivingCompanion = memo(function MobileLivingCompanion({
  mood,
  busy = false,
  isTyping = false,
  isScrolling = false,
  size = 48,
  staticOnly = false,
  onPress,
  accessibilityLabel,
}: {
  mood: MobileCompanionMood;
  busy?: boolean;
  isTyping?: boolean;
  isScrolling?: boolean;
  size?: number;
  staticOnly?: boolean;
  onPress?: () => void;
  accessibilityLabel?: string;
}) {
  const p = usePalette();
  const isFocused = useIsFocused();
  const companionId = useSettings((s) => s.companionId);
  const character = useMemo(() => resolveMobileCompanionCharacter(companionId), [companionId]);
  const [appActive, setAppActive] = useState(() => AppState.currentState === "active");
  const [reducedMotion, setReducedMotion] = useState(false);

  const scaleAnim = useRef(new Animated.Value(1)).current;
  const liftAnim = useRef(new Animated.Value(0)).current;
  const prevMoodRef = useRef<MobileCompanionMood>(mood);

  useEffect(() => {
    const appSub = AppState.addEventListener("change", (next) => {
      setAppActive(next === "active");
    });
    let mounted = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((val) => {
        if (mounted) setReducedMotion(Boolean(val));
      })
      .catch(() => undefined);
    const motionSub = AccessibilityInfo.addEventListener("reduceMotionChanged", (val) => {
      setReducedMotion(Boolean(val));
    });
    return () => {
      mounted = false;
      appSub.remove();
      motionSub.remove();
    };
  }, []);

  // Crisp one-shot native-driver spring bounce whenever the companion's mood transitions.
  useEffect(() => {
    if (prevMoodRef.current === mood) return;
    prevMoodRef.current = mood;
    if (reducedMotion || !appActive || !isFocused) return;
    Animated.sequence([
      Animated.parallel([
        Animated.spring(scaleAnim, { toValue: 1.07, damping: 14, stiffness: 320, useNativeDriver: true }),
        Animated.timing(liftAnim, { toValue: -3, duration: 110, useNativeDriver: true }),
      ]),
      Animated.parallel([
        Animated.spring(scaleAnim, { toValue: 1, damping: 16, stiffness: 260, useNativeDriver: true }),
        Animated.spring(liftAnim, { toValue: 0, damping: 16, stiffness: 260, useNativeDriver: true }),
      ]),
    ]).start();
  }, [appActive, isFocused, liftAnim, mood, reducedMotion, scaleAnim]);

  const motionClip = useMemo(() => resolveMotionClip(character.id, mood), [character.id, mood]);
  const staticPoster = useMemo(() => resolveStaticPoster(character.id, mood), [character.id, mood]);

  const playMotion =
    !staticOnly &&
    shouldPlayCompanionMotion({
      appActive,
      screenFocused: isFocused,
      reducedMotion,
      hasMotionClip: motionClip !== null,
      mood,
      busy,
      isTyping,
      isScrolling,
    });

  const handlePress = useCallback(() => {
    if (!reducedMotion) {
      Haptics.selectionAsync().catch(() => undefined);
      Animated.sequence([
        Animated.timing(scaleAnim, { toValue: 0.92, duration: 80, useNativeDriver: true }),
        Animated.spring(scaleAnim, { toValue: 1, damping: 14, stiffness: 300, useNativeDriver: true }),
      ]).start();
    }
    onPress?.();
  }, [onPress, reducedMotion, scaleAnim]);

  const moodMeta = MOBILE_COMPANION_MOOD_META[mood] ?? MOBILE_COMPANION_MOOD_META.idle;
  const imgSource = playMotion && motionClip ? motionClip : staticPoster;
  const frameBg = character.inkPlate ? "#FFFFFF" : p.surface2;
  const borderColor = busy ? p.primary : p.divider;

  const avatar = (
    <Animated.View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: frameBg,
        borderWidth: busy ? 1.5 : 1,
        borderColor,
        overflow: "hidden",
        alignItems: "center",
        justifyContent: "center",
        transform: [{ translateY: liftAnim }, { scale: scaleAnim }],
      }}
    >
      <Image
        source={imgSource}
        resizeMode="cover"
        fadeDuration={0}
        style={{ width: size - 2, height: size - 2, borderRadius: (size - 2) / 2 }}
      />
    </Animated.View>
  );

  if (!onPress) return avatar;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? `${character.name}，当前状态：${moodMeta.label}，点按切换助理形象`}
      onPress={handlePress}
      hitSlop={6}
    >
      {avatar}
    </Pressable>
  );
});

/**
 * Swipe-down companion character picker sheet.
 * Renders ONLY static posters in the 8-character grid (never mounts concurrent animated WebPs).
 */
export function CompanionPickerSheet({
  visible,
  mood,
  onDismiss,
}: {
  visible: boolean;
  mood: MobileCompanionMood;
  onDismiss: () => void;
}) {
  const p = usePalette();
  const companionId = useSettings((s) => s.companionId);
  const setSettings = useSettings((s) => s.set);
  const active = resolveMobileCompanionCharacter(companionId);
  const moodMeta = MOBILE_COMPANION_MOOD_META[mood] ?? MOBILE_COMPANION_MOOD_META.idle;

  return (
    <PocketSheet
      visible={visible}
      onDismiss={onDismiss}
      title="切换助理形象"
      sub={`当前：${active.name} · ${moodMeta.label}（${moodMeta.tagline}）`}
      maxHeight="78%"
    >
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        {MOBILE_COMPANION_CHARACTERS.map((char) => {
          const selected = char.id === active.id;
          const poster = resolveStaticPoster(char.id, "idle");
          return (
            <Pressable
              key={char.id}
              accessibilityRole="radio"
              accessibilityState={{ selected }}
              accessibilityLabel={`${char.name}，${char.tagline}`}
              onPress={() => {
                Haptics.selectionAsync().catch(() => undefined);
                setSettings({ companionId: char.id });
                onDismiss();
              }}
              style={({ pressed }) => ({
                width: "48%",
                flexGrow: 1,
                flexDirection: "row",
                alignItems: "center",
                gap: 10,
                paddingHorizontal: 11,
                paddingVertical: 10,
                borderRadius: radius.md,
                backgroundColor: selected ? p.accentContainer : pressed ? p.surface3 : p.surface,
                borderWidth: selected ? 1.5 : StyleSheet.hairlineWidth,
                borderColor: selected ? p.primary : p.divider,
              })}
            >
              <View
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: 22,
                  backgroundColor: char.inkPlate ? "#FFFFFF" : p.surface2,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: p.divider,
                  overflow: "hidden",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Image
                  source={poster}
                  resizeMode="cover"
                  fadeDuration={0}
                  style={{ width: 42, height: 42, borderRadius: 21 }}
                />
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink }}>
                    {char.name}
                  </Text>
                  {selected ? <MaterialCommunityIcons name="check-circle" size={14} color={p.primary} /> : null}
                </View>
                <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted }}>
                  {char.tagline}
                </Text>
              </View>
            </Pressable>
          );
        })}
      </View>
    </PocketSheet>
  );
}
