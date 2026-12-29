import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode } from "react";
import { AppState, Keyboard, Modal, PanResponder, Pressable, ScrollView, StyleSheet, View, useWindowDimensions } from "react-native";
import { IconButton } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated, {
  cancelAnimation, useAnimatedStyle, useReducedMotion, useSharedValue, withRepeat, withSpring, withTiming, type SharedValue,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import * as Haptics from "expo-haptics";
import { canStartSheetSwipeDown, clampSheetDragOffset, shouldDismissSheetSwipe } from "../../lib/sheetSwipe";
import { PORTRAIT, type createHeroScroll } from "../../lib/phoneHeroScroll";
import { resolveHeroOriginVisualSize, resolveHeroPortraitScale } from "../../lib/mobileScrollStability";
import { usePalette } from "../../theme/theme";
import { motion, radius, space } from "../../theme/tokens";
import { POCKET_SPRING, useReducedMotionFlag } from "../../theme/pocketMotion";
import { PocketKeyboardAvoidingView } from "../PocketKeyboardAvoidingView";
import { resolveRadioHudPalette } from "./MobileHudChrome";
import { PhoneIdentityFields, ProfileSummary, usePhoneProfile } from "./PhoneIdentityFields";

export type PhoneHeroProps = {
  name: string;
  status: string;
  workspace: string;
  active: boolean;
  compact: boolean;
  scroll?: ReturnType<typeof createHeroScroll>;
  renderCompanion: (size: number) => ReactNode;
};

type Origin = { x: number; y: number; size: number };
const EXPANDED = 112;
// Near-critical morph spring for portrait reveal; form never moves under a finger.
const REVEAL = POCKET_SPRING?.morph ?? POCKET_SPRING?.hudSnap ?? { ...POCKET_SPRING.snappy, damping: 26 };
const HUD_SNAP = POCKET_SPRING?.hudSnap ?? POCKET_SPRING.snappy;

export function PhoneAssistantHero(props: PhoneHeroProps) {
  const { name, scroll, active, compact, status, renderCompanion } = props;
  const p = usePalette();
  const [origin, setOrigin] = useState<Origin | null>(null);
  const [foreground, setForeground] = useState(() => AppState.currentState === "active");
  const ref = useRef<ComponentRef<typeof View>>(null);
  const reducedAtStart = useReducedMotion();
  const reducedLive = useReducedMotionFlag();
  const reduced = reducedAtStart || reducedLive;
  const breath = useSharedValue(1);
  const scale = useSharedValue(1);
  const lastScaleTargetRef = useRef(1);
  const hubPalette = resolveRadioHudPalette(Boolean(p?.dark));

  useEffect(() => {
    const sub = AppState.addEventListener("change", state => setForeground(state === "active"));
    return () => sub.remove();
  }, []);
  useEffect(() => {
    if (active && foreground && !origin && !reduced && !compact) {
      breath.set(withRepeat(withTiming(1.03, { duration: motion.breathe }), -1, true));
    } else {
      breath.set(1);
    }
    return () => cancelAnimation(breath);
  }, [active, foreground, origin, reduced, compact, breath]);
  useEffect(() => {
    const move = (small: boolean) => {
      const target = resolveHeroPortraitScale(small || compact);
      if (reduced) {
        lastScaleTargetRef.current = target;
        scale.set(target);
        return;
      }
      if (target === lastScaleTargetRef.current) return;
      lastScaleTargetRef.current = target;
      scale.set(withSpring(target, HUD_SNAP));
    };
    if (scroll) {
      const unsubscribe = scroll.subscribe(move);
      return () => {
        unsubscribe();
        cancelAnimation(scale);
      };
    }
    move(false);
    return () => cancelAnimation(scale);
  }, [compact, reduced, scale, scroll]);
  // GPU-only transform animation: outer frame keeps fixed PORTRAIT height so scrolling never triggers Yoga relayout.
  const image = useAnimatedStyle(() => ({ transform: [{ scale: scale.get() * breath.get() }] }));
  const close = useCallback(() => setOrigin(null), []);
  const open = () => {
    if (!active || origin) return;
    Keyboard.dismiss();
    if (!reduced) void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
    ref.current?.measureInWindow((x, y, width, height) => {
      if (width && height) {
        setOrigin({ x: x + width / 2, y: y + height / 2, size: resolveHeroOriginVisualSize(height, scale.get()) });
      }
    });
  };

  return (
    <>
      <Pressable
        onPress={open} testID="assistant-hero" ref={ref} collapsable={false}
        accessibilityRole="button" accessibilityLabel={`编辑${name}的身份，${status}`} accessibilityState={{ expanded: !!origin }}
        style={({ pressed }) => ({
          opacity: origin ? 0 : pressed ? 0.88 : 1,
          transform: [{ scale: pressed && !reduced ? 0.96 : 1 }],
        })}
      >
        <View style={styles.frame}>
          <View
            pointerEvents="none"
            style={[
              styles.heroHalo,
              {
                backgroundColor: p?.surface2 ?? hubPalette.surface,
                borderColor: p?.divider ?? hubPalette.border,
              },
            ]}
          />
          <Animated.View style={[styles.portrait, image]}>{renderCompanion(PORTRAIT)}</Animated.View>
        </View>
      </Pressable>
      {origin ? (
        <IdentityModal {...props} origin={origin} reduced={reduced} close={close} />
      ) : null}
    </>
  );
}

function useGrip(avatarSize: number, dismiss: () => void, drag: SharedValue<number>, reduced: boolean) {
  return useMemo(() => PanResponder.create({
    // The grab area has no buttons. Claim DOWN here: without a responder a
    // native Android Modal may drop the rest of the touch stream.
    onStartShouldSetPanResponder: () => true,
    onPanResponderTerminationRequest: () => false,
    onMoveShouldSetPanResponder: (_, g) => canStartSheetSwipeDown({ ...g, fromHandle: true }),
    onPanResponderMove: (_, gesture) => { if (!reduced) drag.set(clampSheetDragOffset(gesture.dy, avatarSize)); },
    onPanResponderRelease: (_, gesture) => {
      if (canStartSheetSwipeDown({ ...gesture, fromHandle: true }) &&
          shouldDismissSheetSwipe({ ...gesture, distanceThreshold: avatarSize / 2 })) dismiss();
      else if (!reduced) drag.set(withSpring(0, POCKET_SPRING.snappy));
    },
    onPanResponderTerminate: () => { if (!reduced) drag.set(withSpring(0, POCKET_SPRING.snappy)); },
  }), [avatarSize, dismiss, drag, reduced]);
}

function IdentityModal({ origin, close, status, workspace, renderCompanion, reduced, active }: PhoneHeroProps & {
  origin: Origin; reduced: boolean; close: () => void;
}) {
  const p = usePalette();
  const hubPalette = resolveRadioHudPalette(Boolean(p?.dark));
  const profile = usePhoneProfile();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const destination = useRef<ComponentRef<typeof View>>(null);
  const didMeasure = useRef(false);
  const closing = useRef(false);
  const delta = useSharedValue({ x: 0, y: 0 });
  const progress = useSharedValue(0);
  const drag = useSharedValue(0);
  const avatarSize = height < 2 * EXPANDED + 420 ? 88 : EXPANDED;
  const destinationSize = origin.size / avatarSize;

  const dismiss = useCallback(() => {
    if (closing.current) return;
    closing.current = true;
    profile.journal.dismiss();
    Keyboard.dismiss();
    if (reduced || !didMeasure.current) { close(); return; }
    drag.set(withSpring(0, POCKET_SPRING.press));
    progress.set(withSpring(0, POCKET_SPRING.snappy, finished => {
      if (finished) scheduleOnRN(close);
    }));
  }, [close, reduced, progress, drag, profile.journal]);
  useEffect(() => { if (!active) dismiss(); }, [active, dismiss]);

  const measure = () => {
    if (didMeasure.current || closing.current) return;
    destination.current?.measureInWindow((x, y, width, measuredHeight) => {
      if (closing.current || didMeasure.current) return;
      didMeasure.current = true;
      delta.set({ x: origin.x - x - width / 2, y: origin.y - y - measuredHeight / 2 });
      progress.set(reduced ? 1 : withSpring(1, REVEAL));
    });
  };

  const swipe = useGrip(avatarSize, dismiss, drag, reduced);

  const fade = useAnimatedStyle(() => ({ opacity: Math.max(0, Math.min(1, progress.get())) }));
  const card = useAnimatedStyle(() => ({ transform: [{ translateY: drag.get() }] }));
  const zoom = useAnimatedStyle(() => ({
    opacity: Math.min(1, progress.get() * 5),
    transform: [
      { translateX: (1 - progress.get()) * delta.get().x },
      { translateY: (1 - progress.get()) * delta.get().y },
      { scale: destinationSize + (1 - destinationSize) * progress.get() },
    ],
  }));

  return (
    <Modal visible transparent animationType="none" onRequestClose={dismiss} statusBarTranslucent navigationBarTranslucent>
      <PocketKeyboardAvoidingView insideModal style={{ flex: 1 }}>
        <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: p.scrim }, fade]}>
          <Pressable accessible={false} testID="identity-backdrop" onPress={dismiss} style={StyleSheet.absoluteFill} />
        </Animated.View>
        <View
          pointerEvents="box-none"
          style={[styles.stage, { paddingTop: insets.top + space.sm, paddingBottom: insets.bottom + space.sm,
            paddingHorizontal: Math.max(space.md, insets.left, insets.right) }]}
          accessibilityViewIsModal onAccessibilityEscape={dismiss}
        >
          <Animated.View testID="assistant-identity-card" style={[styles.card, card]}>
            <Animated.View
              style={[
                StyleSheet.absoluteFill,
                styles.surface,
                { backgroundColor: p?.surface ?? hubPalette.plate, borderColor: p?.divider ?? hubPalette.border },
                fade,
              ]}
            />
            <View testID="identity-drag" style={styles.grab} {...swipe.panHandlers}>
              <Animated.View style={[styles.handle, { backgroundColor: p?.sheetHandle ?? hubPalette.borderSoft }, fade]} />
              <View ref={destination} collapsable={false} onLayout={measure} style={{ width: avatarSize, height: avatarSize }}>
                <Animated.View style={zoom}>{renderCompanion(avatarSize)}</Animated.View>
              </View>
            </View>
            <Animated.View style={[styles.details, fade]}>
              <ScrollView keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" contentContainerStyle={styles.content}>
                <ProfileSummary profile={profile} status={status} workspace={workspace} />
                <PhoneIdentityFields profile={profile} />
              </ScrollView>
            </Animated.View>
            <Animated.View style={[styles.close, fade]}>
              <IconButton icon="close" accessibilityLabel="收起身份卡" size={22} iconColor={p.ink} onPress={dismiss} />
            </Animated.View>
          </Animated.View>
        </View>
      </PocketKeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  frame: { width: PORTRAIT, height: PORTRAIT, alignItems: "center", justifyContent: "center" },
  heroHalo: {
    position: "absolute",
    top: 4,
    right: 4,
    bottom: 4,
    left: 4,
    borderRadius: PORTRAIT / 2,
    borderWidth: StyleSheet.hairlineWidth,
  },
  portrait: { width: PORTRAIT, height: PORTRAIT, flexShrink: 0 },
  stage: { flex: 1, alignItems: "center", justifyContent: "center" },
  card: { width: "100%", maxWidth: 424, maxHeight: "100%", flexShrink: 1 },
  surface: { borderRadius: radius.xl, borderWidth: StyleSheet.hairlineWidth },
  grab: { alignItems: "center", gap: space.md, paddingVertical: space.md },
  handle: { width: 38, height: 4, borderRadius: radius.pill },
  close: { position: "absolute", right: space.xs, top: space.xs },
  details: { flexShrink: 1, minHeight: 0 },
  content: { paddingHorizontal: space.lg, paddingBottom: space.lg, gap: space.md },
});
