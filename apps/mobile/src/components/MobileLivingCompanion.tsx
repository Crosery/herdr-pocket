/**
 * Living Dynamic Mobile Companion portrait + swipe-down avatar & nickname picker sheet.
 *
 * - Supports all 8 unique visual companion portraits with real Google Flow Veo animated `.webp`
 *   clips and crisp static posters (default assistant name `"小羊"`, user-customizable).
 * - Strict 8-slot per-character isolation: ZERO cross-character poster or motion leakage.
 * - iOS plays animated `.webp` natively via `PocketAnimatedImageView` (Apple ImageIO +
 *   `CAKeyframeAnimation`, zero third-party CocoaPods); Android plays animated `.webp` via Fresco `<Image>`.
 * - Auto-pauses cleanly on app background, screen blur, reduced-motion, or active scrolling/typing.
 * - Uses native-driver `Animated` springs (`useNativeDriver: true`) with subtle ambient halo on busy
 *   and zero 2-image flash across mood/avatar changes.
 * - Zero bottom-right green status dot and zero emojis.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AccessibilityInfo,
  Animated,
  AppState,
  Easing,
  Image,
  Platform,
  Pressable,
  StyleSheet,
  TextInput,
  View,
  type ImageSourcePropType,
} from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { useIsFocused } from "expo-router";
import { isLiveAvatarId } from "@herdr-pocket/protocol";
import { PocketAnimatedImageView } from "../../modules/pocket-native";
import {
  ASSISTANT_CUSTOM_NAME_MAX_LEN,
  DEFAULT_ASSISTANT_NAME,
  MOBILE_COMPANION_CHARACTERS,
  MOBILE_COMPANION_MOOD_META,
  resolveAssistantDisplayName,
  resolveMobileCompanionCharacter,
  resolveMobileCompanionMotionPath,
  resolveMobileCompanionPosterPath,
  shouldPlayCompanionMotion,
  type MobileCompanionCharacterId,
  type MobileCompanionMood,
} from "../lib/mobileCompanion";
import { pushGlobalAppearanceSettings } from "../lib/assistant";
import { useSettings } from "../lib/store";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";
import { LiveAvatarDiySheet, LiveAvatarPickerSection } from "./LiveAvatarDiySheet";
import { LiveDynamicAvatar } from "./LiveDynamicAvatar";
import { PocketSheet } from "./pocket";

const POSTER_BY_PATH: Readonly<Record<string, ImageSourcePropType>> = {
  "posters/xiaoyang-ink.webp": require("../../assets/companions/posters/xiaoyang-ink.webp"),
  "posters/xiaoyang-night.webp": require("../../assets/companions/posters/xiaoyang-night.webp"),
  "posters/xiaoyang-ink-pocket-wave.webp": require("../../assets/companions/posters/xiaoyang-ink-pocket-wave.webp"),
  "posters/xiaoyang-ink-pocket-peek.webp": require("../../assets/companions/posters/xiaoyang-ink-pocket-peek.webp"),
  "posters/xiaoyang-ink-pocket-cheer.webp": require("../../assets/companions/posters/xiaoyang-ink-pocket-cheer.webp"),
  "color-xiaoyang/default.webp": require("../../assets/companions/color-xiaoyang/default.webp"),
  "color-xiaoyang/hello.webp": require("../../assets/companions/color-xiaoyang/hello.webp"),
  "color-xiaoyang/yay.webp": require("../../assets/companions/color-xiaoyang/yay.webp"),
  "color-xiaoyang/waiting.webp": require("../../assets/companions/color-xiaoyang/waiting.webp"),
  "color-xiaoyang/sleepy.webp": require("../../assets/companions/color-xiaoyang/sleepy.webp"),
  "color-xiaoyang/working-still.webp": require("../../assets/companions/color-xiaoyang/working-still.webp"),
  "posters/kuro-cat.webp": require("../../assets/companions/posters/kuro-cat.webp"),
  "posters/shiba-dev.webp": require("../../assets/companions/posters/shiba-dev.webp"),
  "posters/fox-architect.webp": require("../../assets/companions/posters/fox-architect.webp"),
  "posters/panda-ops.webp": require("../../assets/companions/posters/panda-ops.webp"),
};

/**
 * Bundled per-character animated `.webp` clips (strictly isolated by character folder).
 * Slot 1 (`xiaoyang`) maps ONLY to close-up `xiaoyang-ink/{idle,listening,thinking,happy,sleepy}.webp`
 * and NEVER leaks pocket `greeting.webp` or full-body scene clips.
 */
const MOTION_BY_PATH: Readonly<Record<string, ImageSourcePropType>> = {
  "motion/xiaoyang-ink/idle.webp": require("../../assets/companions/motion/xiaoyang-ink/idle.webp"),
  "motion/xiaoyang-ink/listening.webp": require("../../assets/companions/motion/xiaoyang-ink/listening.webp"),
  "motion/xiaoyang-ink/thinking.webp": require("../../assets/companions/motion/xiaoyang-ink/thinking.webp"),
  "motion/xiaoyang-ink/happy.webp": require("../../assets/companions/motion/xiaoyang-ink/happy.webp"),
  "motion/xiaoyang-ink/sleepy.webp": require("../../assets/companions/motion/xiaoyang-ink/sleepy.webp"),
  "motion/xiaoyang-color/idle.webp": require("../../assets/companions/motion/xiaoyang-color/idle.webp"),
  "motion/xiaoyang-color/thinking.webp": require("../../assets/companions/motion/xiaoyang-color/thinking.webp"),
  "motion/xiaoyang-color/happy.webp": require("../../assets/companions/motion/xiaoyang-color/happy.webp"),
  "motion/xiaoyang-night/idle.webp": require("../../assets/companions/motion/xiaoyang-night/idle.webp"),
  "motion/xiaoyang-night/thinking.webp": require("../../assets/companions/motion/xiaoyang-night/thinking.webp"),
  "motion/xiaoyang-night/happy.webp": require("../../assets/companions/motion/xiaoyang-night/happy.webp"),
  "motion/xiaoyang-pocket/idle.webp": require("../../assets/companions/motion/xiaoyang-pocket/idle.webp"),
  "motion/xiaoyang-pocket/thinking.webp": require("../../assets/companions/motion/xiaoyang-pocket/thinking.webp"),
  "motion/xiaoyang-pocket/happy.webp": require("../../assets/companions/motion/xiaoyang-pocket/happy.webp"),
  "motion/kuro-cat/idle.webp": require("../../assets/companions/motion/kuro-cat/idle.webp"),
  "motion/kuro-cat/thinking.webp": require("../../assets/companions/motion/kuro-cat/thinking.webp"),
  "motion/kuro-cat/happy.webp": require("../../assets/companions/motion/kuro-cat/happy.webp"),
  "motion/shiba-dev/idle.webp": require("../../assets/companions/motion/shiba-dev/idle.webp"),
  "motion/shiba-dev/thinking.webp": require("../../assets/companions/motion/shiba-dev/thinking.webp"),
  "motion/shiba-dev/happy.webp": require("../../assets/companions/motion/shiba-dev/happy.webp"),
  "motion/fox-architect/idle.webp": require("../../assets/companions/motion/fox-architect/idle.webp"),
  "motion/fox-architect/thinking.webp": require("../../assets/companions/motion/fox-architect/thinking.webp"),
  "motion/fox-architect/happy.webp": require("../../assets/companions/motion/fox-architect/happy.webp"),
  "motion/panda-ops/idle.webp": require("../../assets/companions/motion/panda-ops/idle.webp"),
  "motion/panda-ops/thinking.webp": require("../../assets/companions/motion/panda-ops/thinking.webp"),
  "motion/panda-ops/happy.webp": require("../../assets/companions/motion/panda-ops/happy.webp"),
};

export function resolveMobileCompanionStaticPoster(
  characterId: MobileCompanionCharacterId,
  mood: MobileCompanionMood = "idle",
): ImageSourcePropType {
  const path = resolveMobileCompanionPosterPath(characterId, mood);
  return POSTER_BY_PATH[path] ?? POSTER_BY_PATH["posters/xiaoyang-ink.webp"]!;
}

function resolveStaticPoster(characterId: MobileCompanionCharacterId, mood: MobileCompanionMood): ImageSourcePropType {
  return resolveMobileCompanionStaticPoster(characterId, mood);
}

function resolveMotionClip(characterId: MobileCompanionCharacterId, mood: MobileCompanionMood): ImageSourcePropType | null {
  const primaryPath = resolveMobileCompanionMotionPath(characterId, mood);
  const exact = MOTION_BY_PATH[primaryPath];
  if (exact) return exact;
  // Strictly stay within this character's OWN motion folder (never leak another character's clip).
  const idlePath = resolveMobileCompanionMotionPath(characterId, "idle");
  return MOTION_BY_PATH[idlePath] ?? null;
}

function resolveAssetUri(source: ImageSourcePropType | null): string | null {
  if (!source) return null;
  try {
    const resolved = Image.resolveAssetSource(source);
    return resolved?.uri?.trim() || null;
  } catch {
    return null;
  }
}

export const MobileLivingCompanion = memo(function MobileLivingCompanion({
  mood,
  busy = false,
  isTyping = false,
  isScrolling = false,
  pauseWhenIdle = true,
  size = 48,
  staticOnly = false,
  characterId,
  ignoreLiveRig = false,
  onPress,
  accessibilityLabel,
}: {
  mood: MobileCompanionMood;
  busy?: boolean;
  isTyping?: boolean;
  isScrolling?: boolean;
  /** When false (used by the hero centered header & welcome avatar), stays dynamically alive at rest. */
  pauseWhenIdle?: boolean;
  size?: number;
  staticOnly?: boolean;
  /** Optional preview character override (used by onboarding avatar selector so each tile animates its own companion). */
  characterId?: MobileCompanionCharacterId;
  /** Skip overriding with the globally saved live rig when previewing built-in companions explicitly. */
  ignoreLiveRig?: boolean;
  onPress?: () => void;
  accessibilityLabel?: string;
}) {
  const p = usePalette();
  const isFocused = useIsFocused();
  const companionId = useSettings((s) => s.companionId);
  const lastBuiltInCompanionId = useSettings((s) => s.lastBuiltInCompanionId);
  const liveAvatarDiyEnabled = useSettings((s) => s.liveAvatarDiyEnabled);
  const liveAvatarRig = useSettings((s) => s.liveAvatarRig);
  const assistantCustomName = useSettings((s) => s.assistantCustomName);
  const liveRigActive =
    !ignoreLiveRig && !characterId && liveAvatarDiyEnabled && isLiveAvatarId(companionId) && liveAvatarRig !== null;
  const effectiveStaticId =
    characterId ?? (isLiveAvatarId(companionId) ? lastBuiltInCompanionId : companionId);
  const character = useMemo(() => resolveMobileCompanionCharacter(effectiveStaticId), [effectiveStaticId]);
  const displayName = useMemo(() => resolveAssistantDisplayName(assistantCustomName), [assistantCustomName]);
  const [appActive, setAppActive] = useState(() => AppState.currentState === "active");
  const [reducedMotion, setReducedMotion] = useState(false);

  const [scaleAnim] = useState(() => new Animated.Value(1));
  const [liftAnim] = useState(() => new Animated.Value(0));
  const [breathAnim] = useState(() => new Animated.Value(1));
  const combinedScale = useMemo(() => Animated.multiply(scaleAnim, breathAnim), [breathAnim, scaleAnim]);
  const [haloOpacity] = useState(() => new Animated.Value(0));
  const [haloScale] = useState(() => new Animated.Value(1));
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
      pauseWhenIdle,
    });

  const canAnimateLiving = !staticOnly && appActive && isFocused && !reducedMotion && !isScrolling;

  // Subtle ambient halo pulse while assistant is actively busy/thinking (auto-pauses cleanly).
  useEffect(() => {
    if (!canAnimateLiving || !busy) {
      haloOpacity.stopAnimation();
      haloScale.stopAnimation();
      haloOpacity.setValue(0);
      haloScale.setValue(1);
      return;
    }
    const loop = Animated.loop(
      Animated.parallel([
        Animated.sequence([
          Animated.timing(haloOpacity, {
            toValue: 0.42,
            duration: 950,
            easing: Easing.inOut(Easing.sin),
            useNativeDriver: true,
          }),
          Animated.timing(haloOpacity, {
            toValue: 0.14,
            duration: 950,
            easing: Easing.inOut(Easing.sin),
            useNativeDriver: true,
          }),
        ]),
        Animated.sequence([
          Animated.timing(haloScale, {
            toValue: 1.09,
            duration: 950,
            easing: Easing.inOut(Easing.sin),
            useNativeDriver: true,
          }),
          Animated.timing(haloScale, {
            toValue: 1,
            duration: 950,
            easing: Easing.inOut(Easing.sin),
            useNativeDriver: true,
          }),
        ]),
      ]),
    );
    loop.start();
    return () => {
      loop.stop();
      haloOpacity.setValue(0);
      haloScale.setValue(1);
    };
  }, [busy, canAnimateLiving, haloOpacity, haloScale]);

  // Subtle living breath when hero avatar is active at rest (auto-pauses cleanly on blur/bg/scroll).
  useEffect(() => {
    const shouldBreathe = canAnimateLiving && (!pauseWhenIdle || motionClip === null);
    if (!shouldBreathe) {
      breathAnim.stopAnimation();
      breathAnim.setValue(1);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(breathAnim, {
          toValue: 1.022,
          duration: 1600,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
        Animated.timing(breathAnim, {
          toValue: 1,
          duration: 1600,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => {
      loop.stop();
      breathAnim.setValue(1);
    };
  }, [breathAnim, canAnimateLiving, motionClip, pauseWhenIdle]);

  const handlePress = useCallback(() => {
    if (!reducedMotion) {
      Haptics.selectionAsync().catch(() => undefined);
      Animated.sequence([
        Animated.timing(scaleAnim, { toValue: 0.91, duration: 80, useNativeDriver: true }),
        Animated.spring(scaleAnim, { toValue: 1.04, damping: 12, stiffness: 340, useNativeDriver: true }),
        Animated.spring(scaleAnim, { toValue: 1, damping: 16, stiffness: 280, useNativeDriver: true }),
      ]).start();
    }
    onPress?.();
  }, [onPress, reducedMotion, scaleAnim]);

  const moodMeta = MOBILE_COMPANION_MOOD_META[mood] ?? MOBILE_COMPANION_MOOD_META.idle;
  const nativeAnimatedUri = useMemo(
    () => (Platform.OS === "ios" && PocketAnimatedImageView && !staticOnly && motionClip ? resolveAssetUri(motionClip) : null),
    [motionClip, staticOnly],
  );
  if (liveRigActive && liveAvatarRig) {
    return (
      <LiveDynamicAvatar
        rig={liveAvatarRig}
        size={size}
        mood={mood}
        busy={busy}
        staticOnly={staticOnly}
        onPress={onPress}
        accessibilityLabel={
          accessibilityLabel ?? `${displayName}，当前状态：${moodMeta.label}，点按切换助理形象与昵称`
        }
      />
    );
  }
  const useIosNativeAnimated = Platform.OS === "ios" && PocketAnimatedImageView !== null && nativeAnimatedUri !== null;
  const imgSource = playMotion && motionClip ? motionClip : staticPoster;
  const frameBg = character.inkPlate ? "#FFF7FA" : p.dark ? "#2E2436" : "#FFF5F8";
  const borderColor = busy ? p.primary : p.accentBorder;
  const innerSize = size - 2;
  const NativeAnimatedView = PocketAnimatedImageView;

  const avatar = (
    <View
      style={{
        width: size,
        height: size,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Animated.View
        pointerEvents="none"
        style={{
          position: "absolute",
          width: size + 6,
          height: size + 6,
          borderRadius: (size + 6) / 2,
          borderWidth: 1.5,
          borderColor: p.primary,
          opacity: haloOpacity,
          transform: [{ scale: haloScale }],
        }}
      />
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
          transform: [{ translateY: liftAnim }, { scale: combinedScale }],
        }}
      >
        {useIosNativeAnimated && NativeAnimatedView ? (
          <NativeAnimatedView
            uri={nativeAnimatedUri}
            paused={!playMotion}
            contentMode="cover"
            style={{ width: innerSize, height: innerSize, borderRadius: innerSize / 2 }}
          />
        ) : (
          <Image
            source={imgSource}
            resizeMode="cover"
            fadeDuration={0}
            style={{ width: innerSize, height: innerSize, borderRadius: innerSize / 2 }}
          />
        )}
      </Animated.View>
    </View>
  );

  if (!onPress) return avatar;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? `${displayName}，当前状态：${moodMeta.label}，点按切换助理形象与昵称`}
      onPress={handlePress}
      hitSlop={6}
    >
      {avatar}
    </Pressable>
  );
});

/**
 * Minimal swipe-down companion avatar & custom nickname picker sheet.
 * Renders ONLY static visual portraits in a clean nameless 4×2 grid
 * (never mounts concurrent animated WebPs, zero verbose subtitle or forced character names).
 */
const ASSISTANT_CUSTOM_NAME_SYNC_DEBOUNCE_MS = 250;

export function CompanionPickerSheet({
  visible,
  onDismiss,
}: {
  visible: boolean;
  mood?: MobileCompanionMood;
  onDismiss: () => void;
}) {
  const p = usePalette();
  const companionId = useSettings((s) => s.companionId);
  const lastBuiltInCompanionId = useSettings((s) => s.lastBuiltInCompanionId);
  const liveAvatarDiyEnabled = useSettings((s) => s.liveAvatarDiyEnabled);
  const liveAvatarRig = useSettings((s) => s.liveAvatarRig);
  const assistantCustomName = useSettings((s) => s.assistantCustomName);
  const setSettings = useSettings((s) => s.set);
  const [diySheetOpen, setDiySheetOpen] = useState(false);
  const liveRigSelected = liveAvatarDiyEnabled && isLiveAvatarId(companionId) && liveAvatarRig !== null;
  const active = resolveMobileCompanionCharacter(isLiveAvatarId(companionId) ? lastBuiltInCompanionId : companionId);
  const hasCustomName = Boolean(assistantCustomName.trim());
  const nameSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingNameRef = useRef<string | null>(null);

  const flushPendingCustomName = useCallback(() => {
    if (nameSyncTimerRef.current !== null) {
      clearTimeout(nameSyncTimerRef.current);
      nameSyncTimerRef.current = null;
    }
    if (pendingNameRef.current !== null) {
      const pending = pendingNameRef.current;
      pendingNameRef.current = null;
      void pushGlobalAppearanceSettings({ customName: pending });
    }
  }, []);

  useEffect(() => {
    return () => {
      flushPendingCustomName();
    };
  }, [flushPendingCustomName]);

  const handleDismiss = useCallback(() => {
    flushPendingCustomName();
    onDismiss();
  }, [flushPendingCustomName, onDismiss]);

  const handleCustomNameChange = useCallback(
    (next: string) => {
      setSettings({ assistantCustomName: next });
      pendingNameRef.current = next;
      if (nameSyncTimerRef.current !== null) {
        clearTimeout(nameSyncTimerRef.current);
      }
      nameSyncTimerRef.current = setTimeout(() => {
        nameSyncTimerRef.current = null;
        const latest = pendingNameRef.current;
        pendingNameRef.current = null;
        if (latest !== null) {
          void pushGlobalAppearanceSettings({ customName: latest });
        }
      }, ASSISTANT_CUSTOM_NAME_SYNC_DEBOUNCE_MS);
    },
    [setSettings],
  );

  return (
    <PocketSheet
      visible={visible}
      onDismiss={handleDismiss}
      title="助理形象"
      maxHeight="72%"
    >
      <View style={{ gap: space.md }}>
        {/* Minimal nickname input (visual placeholder `小羊`, screen-reader hint preserved) */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            paddingHorizontal: space.md,
            minHeight: 42,
            borderRadius: radius.md,
            backgroundColor: p.surface2,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: p.divider,
          }}
        >
          <MaterialCommunityIcons name="pencil-outline" size={16} color={p.muted} />
          <TextInput
            value={assistantCustomName}
            onChangeText={handleCustomNameChange}
            onSubmitEditing={flushPendingCustomName}
            placeholder={DEFAULT_ASSISTANT_NAME}
            placeholderTextColor={p.faint}
            maxLength={ASSISTANT_CUSTOM_NAME_MAX_LEN}
            returnKeyType="done"
            accessibilityLabel="助理昵称"
            accessibilityHint={`给助理起个名字，默认${DEFAULT_ASSISTANT_NAME}`}
            style={{
              flex: 1,
              minWidth: 0,
              fontFamily: fonts.body,
              fontSize: 14.5,
              color: p.ink,
              paddingVertical: 9,
            }}
          />
          {hasCustomName ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`恢复默认名字${DEFAULT_ASSISTANT_NAME}`}
              hitSlop={8}
              onPress={() => {
                Haptics.selectionAsync().catch(() => undefined);
                if (nameSyncTimerRef.current !== null) {
                  clearTimeout(nameSyncTimerRef.current);
                  nameSyncTimerRef.current = null;
                }
                pendingNameRef.current = null;
                setSettings({ assistantCustomName: "" });
                void pushGlobalAppearanceSettings({ customName: "" });
              }}
              style={({ pressed }) => ({
                paddingHorizontal: 8,
                paddingVertical: 4,
                borderRadius: radius.pill,
                backgroundColor: pressed ? p.surface3 : p.surface,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.divider,
              })}
            >
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted }}>默认</Text>
            </Pressable>
          ) : null}
        </View>

        {/* Clean nameless 4×2 visual portrait grid */}
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", rowGap: space.md }}>
          {MOBILE_COMPANION_CHARACTERS.map((char, idx) => {
            const selected = !liveRigSelected && char.id === active.id;
            const poster = resolveStaticPoster(char.id, "idle");
            return (
              <Pressable
                key={char.id}
                accessibilityRole="radio"
                accessibilityState={{ selected }}
                accessibilityLabel={`助理头像 ${idx + 1}：${char.tagline}`}
                onPress={() => {
                  Haptics.selectionAsync().catch(() => undefined);
                  setSettings({ companionId: char.id });
                  void pushGlobalAppearanceSettings({ avatarId: char.id });
                }}
                style={({ pressed }) => ({
                  width: "23%",
                  aspectRatio: 1,
                  alignItems: "center",
                  justifyContent: "center",
                  borderRadius: radius.card,
                  backgroundColor: selected ? p.accentContainer : pressed ? p.surface3 : p.surface,
                  borderWidth: selected ? 1.5 : StyleSheet.hairlineWidth,
                  borderColor: selected ? p.primary : p.divider,
                })}
              >
                <View
                  style={{
                    width: 56,
                    height: 56,
                    borderRadius: 28,
                    backgroundColor: char.inkPlate ? "#FFF7FA" : p.dark ? "#2E2436" : "#FFF5F8",
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: p.accentBorder,
                    overflow: "hidden",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Image
                    source={poster}
                    resizeMode="cover"
                    fadeDuration={0}
                    style={{ width: 54, height: 54, borderRadius: 27 }}
                  />
                </View>
                {selected ? (
                  <View
                    style={{
                      position: "absolute",
                      right: 5,
                      top: 5,
                      width: 16,
                      height: 16,
                      borderRadius: 8,
                      backgroundColor: p.primary,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <MaterialCommunityIcons name="check" size={11} color={p.onPrimary} />
                  </View>
                ) : null}
              </Pressable>
            );
          })}
        </View>

        {liveAvatarDiyEnabled ? (
          <LiveAvatarPickerSection
            liveAvatarRig={liveAvatarRig}
            selected={liveRigSelected}
            onSelectLiveRig={(rigId) => {
              Haptics.selectionAsync().catch(() => undefined);
              setSettings({ companionId: rigId });
              void pushGlobalAppearanceSettings({ avatarId: rigId });
            }}
            onOpenStudio={() => setDiySheetOpen(true)}
          />
        ) : null}
      </View>
      {liveAvatarDiyEnabled && diySheetOpen ? (
        <LiveAvatarDiySheet visible={diySheetOpen} onDismiss={() => setDiySheetOpen(false)} />
      ) : null}
    </PocketSheet>
  );
}
