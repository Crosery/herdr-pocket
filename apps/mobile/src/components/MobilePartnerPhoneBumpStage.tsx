import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Animated, Easing, Pressable, StyleSheet, Text, View } from "react-native";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  MOBILE_BUMP_APPROACH_MS,
  MobilePartnerBumpController,
  resolveMobilePartnerBumpMeta,
  type MobilePartnerBumpPhase,
} from "../lib/mobilePartnerPhoneBumpModel";
import { useReducedMotionFlag } from "../theme/pocketMotion";
import { fonts, makePalette, radius, space } from "../theme/tokens";

export interface MobilePartnerPhoneBumpStageProps {
  selfName: string;
  peerName?: string;
  hasInvite?: boolean;
  isDark?: boolean;
  /** Monotonic trigger key (e.g. invite url/code, copy counter, accepted peer id) that auto-plays the bump animation. */
  triggerKey?: string | number | null;
  onReplay?: () => void;
}

/**
 * Native React Native dual-phone near-field contact exchange stage driven
 * exclusively by `useNativeDriver: true` GPU `transform` + `opacity` animations.
 */
export const MobilePartnerPhoneBumpStage = memo(function MobilePartnerPhoneBumpStage({
  selfName,
  peerName,
  hasInvite = false,
  isDark = false,
  triggerKey,
  onReplay,
}: MobilePartnerPhoneBumpStageProps) {
  const p = useMemo(() => makePalette(Boolean(isDark)), [isDark]);
  const reducedMotion = useReducedMotionFlag();
  const reducedRef = useRef(reducedMotion);
  reducedRef.current = reducedMotion;

  const [phase, setPhase] = useState<MobilePartnerBumpPhase>("idle");
  const lastTriggerKeyRef = useRef<string | number | null | undefined>(undefined);

  // Pure native-driver animated values (strictly transform + opacity)
  const selfX = useRef(new Animated.Value(-10)).current;
  const selfRot = useRef(new Animated.Value(-5)).current;
  const peerX = useRef(new Animated.Value(12)).current;
  const peerY = useRef(new Animated.Value(0)).current;
  const peerRot = useRef(new Animated.Value(6)).current;
  const glowScale = useRef(new Animated.Value(0.25)).current;
  const glowOpacity = useRef(new Animated.Value(0)).current;
  const rippleScale = useRef(new Animated.Value(0.25)).current;
  const rippleOpacity = useRef(new Animated.Value(0)).current;
  const cardScale = useRef(new Animated.Value(1)).current;
  const cardOpacity = useRef(new Animated.Value(1)).current;
  const idleLoopRef = useRef<Animated.CompositeAnimation | null>(null);
  const activeAnimRef = useRef<Animated.CompositeAnimation | null>(null);

  const stopAnimations = useCallback(() => {
    idleLoopRef.current?.stop();
    idleLoopRef.current = null;
    activeAnimRef.current?.stop();
    activeAnimRef.current = null;
  }, []);

  const runVisualStage = useCallback(
    (nextPhase: MobilePartnerBumpPhase) => {
      stopAnimations();
      if (reducedRef.current) {
        selfX.setValue(nextPhase === "idle" ? -10 : -5);
        peerX.setValue(nextPhase === "idle" ? 12 : 5);
        peerY.setValue(0);
        selfRot.setValue(0);
        peerRot.setValue(0);
        glowOpacity.setValue(nextPhase === "connected" ? 0.35 : 0);
        glowScale.setValue(0.8);
        rippleOpacity.setValue(0);
        cardScale.setValue(1);
        cardOpacity.setValue(1);
        return;
      }

      if (nextPhase === "idle") {
        selfX.setValue(-10);
        selfRot.setValue(-5);
        peerX.setValue(12);
        peerRot.setValue(6);
        glowOpacity.setValue(0);
        rippleOpacity.setValue(0);
        idleLoopRef.current = Animated.loop(
          Animated.sequence([
            Animated.timing(peerY, {
              toValue: -4,
              duration: 1500,
              easing: Easing.inOut(Easing.sin),
              useNativeDriver: true,
            }),
            Animated.timing(peerY, {
              toValue: 2,
              duration: 1500,
              easing: Easing.inOut(Easing.sin),
              useNativeDriver: true,
            }),
          ]),
        );
        idleLoopRef.current.start();
        return;
      }

      if (nextPhase === "approaching") {
        glowOpacity.setValue(0);
        rippleOpacity.setValue(0);
        activeAnimRef.current = Animated.parallel([
          Animated.timing(selfX, { toValue: 4, duration: MOBILE_BUMP_APPROACH_MS, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
          Animated.timing(selfRot, { toValue: 10, duration: MOBILE_BUMP_APPROACH_MS, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
          Animated.timing(peerX, { toValue: -4, duration: MOBILE_BUMP_APPROACH_MS, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
          Animated.timing(peerY, { toValue: -3, duration: MOBILE_BUMP_APPROACH_MS, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
          Animated.timing(peerRot, { toValue: -10, duration: MOBILE_BUMP_APPROACH_MS, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
        ]);
        activeAnimRef.current.start();
        return;
      }

      if (nextPhase === "kiss_glow") {
        glowScale.setValue(0.28);
        glowOpacity.setValue(0.95);
        rippleScale.setValue(0.28);
        rippleOpacity.setValue(0.9);
        activeAnimRef.current = Animated.parallel([
          Animated.timing(selfX, { toValue: -6, duration: 380, easing: Easing.out(Easing.back(1.2)), useNativeDriver: true }),
          Animated.timing(selfRot, { toValue: -3, duration: 380, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
          Animated.timing(peerX, { toValue: 6, duration: 380, easing: Easing.out(Easing.back(1.2)), useNativeDriver: true }),
          Animated.timing(peerY, { toValue: 1, duration: 380, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
          Animated.timing(peerRot, { toValue: 3, duration: 380, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
          Animated.timing(glowScale, { toValue: 1.32, duration: 420, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
          Animated.timing(glowOpacity, { toValue: 0.2, duration: 420, easing: Easing.out(Easing.quad), useNativeDriver: true }),
          Animated.timing(rippleScale, { toValue: 1.48, duration: 440, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
          Animated.timing(rippleOpacity, { toValue: 0, duration: 440, easing: Easing.out(Easing.quad), useNativeDriver: true }),
        ]);
        activeAnimRef.current.start();
        return;
      }

      if (nextPhase === "card_transfer") {
        cardScale.setValue(0.86);
        cardOpacity.setValue(0.5);
        activeAnimRef.current = Animated.parallel([
          Animated.timing(cardScale, { toValue: 1, duration: 320, easing: Easing.out(Easing.back(1.3)), useNativeDriver: true }),
          Animated.timing(cardOpacity, { toValue: 1, duration: 280, easing: Easing.out(Easing.quad), useNativeDriver: true }),
        ]);
        activeAnimRef.current.start();
        return;
      }

      // Connected calm breathing halo
      glowScale.setValue(0.85);
      glowOpacity.setValue(0.32);
      idleLoopRef.current = Animated.loop(
        Animated.sequence([
          Animated.timing(peerY, { toValue: -2, duration: 1300, easing: Easing.inOut(Easing.sin), useNativeDriver: true }),
          Animated.timing(peerY, { toValue: 1, duration: 1300, easing: Easing.inOut(Easing.sin), useNativeDriver: true }),
        ]),
      );
      idleLoopRef.current.start();
    },
    [cardOpacity, cardScale, glowOpacity, glowScale, peerRot, peerX, peerY, rippleOpacity, rippleScale, selfRot, selfX, stopAnimations],
  );

  const ctrlRef = useRef<MobilePartnerBumpController | null>(null);
  if (!ctrlRef.current) {
    ctrlRef.current = new MobilePartnerBumpController({
      reducedMotion: () => reducedRef.current,
      onPhaseChange: (nextPhase) => {
        setPhase(nextPhase);
        runVisualStage(nextPhase);
      },
    });
  }

  useEffect(() => {
    runVisualStage("idle");
    return () => {
      stopAnimations();
      ctrlRef.current?.dispose();
      ctrlRef.current = null;
    };
  }, [runVisualStage, stopAnimations]);

  useEffect(() => {
    if (triggerKey === undefined || triggerKey === null || triggerKey === "") {
      lastTriggerKeyRef.current = triggerKey;
      return;
    }
    if (lastTriggerKeyRef.current === triggerKey) return;
    lastTriggerKeyRef.current = triggerKey;
    ctrlRef.current?.trigger();
  }, [triggerKey]);

  const handleReplay = useCallback(() => {
    ctrlRef.current?.trigger();
    onReplay?.();
  }, [onReplay]);

  const meta = useMemo(
    () => resolveMobilePartnerBumpMeta({ phase, hasInvite, peerName }),
    [hasInvite, peerName, phase],
  );

  const safeSelfName = (selfName || "").trim() || "我的名片";
  const safePeerName = (peerName || "").trim() || (phase === "connected" ? "新伙伴" : "受邀好友");
  const isConnected = phase === "connected";

  const selfRotDeg = selfRot.interpolate({ inputRange: [-20, 20], outputRange: ["-20deg", "20deg"] });
  const peerRotDeg = peerRot.interpolate({ inputRange: [-20, 20], outputRange: ["-20deg", "20deg"] });

  return (
    <View
      testID="mobile-partner-phone-bump-stage"
      style={[
        styles.stage,
        {
          backgroundColor: p.surface2,
          borderColor: p.accentBorder,
        },
      ]}
    >
      <View style={styles.arena}>
        {/* Radial pearlescent pink + ivory halo anchored at top-edge contact */}
        <View pointerEvents="none" style={styles.haloAnchor}>
          <Animated.View
            style={[
              styles.glowDisc,
              {
                backgroundColor: p.accentContainer,
                opacity: glowOpacity,
                transform: [{ scale: glowScale }],
              },
            ]}
          />
          <Animated.View
            style={[
              styles.rippleRing,
              {
                borderColor: p.primary,
                opacity: rippleOpacity,
                transform: [{ scale: rippleScale }],
              },
            ]}
          />
        </View>

        {/* Left handset: Owner phone */}
        <Animated.View
          style={[
            styles.phone,
            {
              backgroundColor: p.surface,
              borderColor: p.accentBorder,
              transform: [{ translateX: selfX }, { rotate: selfRotDeg }],
            },
          ]}
        >
          <View style={[styles.screen, { backgroundColor: p.page, borderColor: p.divider }]}>
            <View style={[styles.earpiece, { backgroundColor: p.ink }]} />
            <View style={[styles.avatarCircle, { backgroundColor: p.accentContainer, borderColor: p.accentBorder }]}>
              <MaterialCommunityIcons name="star-four-points-outline" size={16} color={p.accentText} />
            </View>
            <Text numberOfLines={1} style={[styles.cardName, { color: p.ink }]}>
              {safeSelfName}
            </Text>
            <View style={[styles.pillTag, { backgroundColor: p.accentContainer }]}>
              <Text numberOfLines={1} style={[styles.pillText, { color: p.accentText }]}>
                我的名片
              </Text>
            </View>
            <Text style={[styles.brandMark, { color: p.faint }]}>ATMAMIS</Text>
          </View>
        </Animated.View>

        {/* Right handset: Friend phone */}
        <Animated.View
          style={[
            styles.phone,
            {
              backgroundColor: p.surface,
              borderColor: isConnected ? p.mint : p.accentBorder,
              transform: [{ translateX: peerX }, { translateY: peerY }, { rotate: peerRotDeg }],
            },
          ]}
        >
          <View style={[styles.screen, { backgroundColor: p.page, borderColor: p.divider }]}>
            <View style={[styles.earpiece, { backgroundColor: p.ink }]} />
            <Animated.View
              style={[
                styles.peerCardInner,
                {
                  opacity: cardOpacity,
                  transform: [{ scale: cardScale }],
                },
              ]}
            >
              <View
                style={[
                  styles.avatarCircle,
                  {
                    backgroundColor: isConnected ? p.mintContainer : p.accentContainer,
                    borderColor: isConnected ? p.mint : p.accentBorder,
                  },
                ]}
              >
                <MaterialCommunityIcons
                  name={isConnected ? "check" : "account-plus-outline"}
                  size={16}
                  color={isConnected ? p.mint : p.accentText}
                />
              </View>
              <Text numberOfLines={1} style={[styles.cardName, { color: p.ink }]}>
                {safePeerName}
              </Text>
              <View style={[styles.pillTag, { backgroundColor: isConnected ? p.mintContainer : p.accentContainer }]}>
                <Text numberOfLines={1} style={[styles.pillText, { color: isConnected ? p.mint : p.accentText }]}>
                  {meta.peerBadgeText}
                </Text>
              </View>
            </Animated.View>
            <Text style={[styles.brandMark, { color: p.faint }]}>ATMAMIS</Text>
          </View>
        </Animated.View>
      </View>

      <View style={styles.footer}>
        <View style={styles.statusRow}>
          <View style={[styles.statusDot, { backgroundColor: isConnected ? p.mint : p.primary }]} />
          <Text numberOfLines={1} style={[styles.statusText, { color: p.muted }]}>
            {meta.statusLabel}
          </Text>
        </View>
        <Pressable
          testID="mobile-partner-bump-replay-btn"
          accessibilityRole="button"
          accessibilityLabel={meta.actionLabel}
          onPress={handleReplay}
          style={({ pressed }) => [
            styles.replayBtn,
            {
              backgroundColor: pressed ? p.surface3 : p.surface,
              borderColor: p.accentBorder,
            },
          ]}
        >
          <MaterialCommunityIcons name="refresh" size={12} color={p.accentText} />
          <Text style={[styles.replayText, { color: p.accentText }]}>{meta.actionLabel}</Text>
        </Pressable>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  stage: {
    width: "100%",
    borderRadius: radius.md,
    borderWidth: 1,
    paddingHorizontal: space.md,
    paddingTop: space.md,
    paddingBottom: space.sm,
    gap: space.sm,
    overflow: "hidden",
  },
  arena: {
    height: 136,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
  },
  haloAnchor: {
    position: "absolute",
    top: -18,
    width: 136,
    height: 136,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 4,
  },
  glowDisc: {
    position: "absolute",
    width: 120,
    height: 120,
    borderRadius: 60,
  },
  rippleRing: {
    position: "absolute",
    width: 128,
    height: 128,
    borderRadius: 64,
    borderWidth: 2,
  },
  phone: {
    width: 96,
    height: 124,
    borderRadius: 20,
    borderWidth: 1.5,
    padding: 4,
    zIndex: 2,
  },
  screen: {
    flex: 1,
    borderRadius: 15,
    borderWidth: 1,
    alignItems: "center",
    paddingTop: 14,
    paddingBottom: 5,
    paddingHorizontal: 5,
    gap: 4,
  },
  earpiece: {
    position: "absolute",
    top: 5,
    width: 26,
    height: 5,
    borderRadius: radius.pill,
    opacity: 0.78,
  },
  peerCardInner: {
    width: "100%",
    alignItems: "center",
    gap: 4,
  },
  avatarCircle: {
    width: 30,
    height: 30,
    borderRadius: 15,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  cardName: {
    fontFamily: fonts.bodyBold,
    fontSize: 11,
    textAlign: "center",
    width: "100%",
  },
  pillTag: {
    paddingHorizontal: 6,
    paddingVertical: 1.5,
    borderRadius: radius.pill,
    maxWidth: "100%",
  },
  pillText: {
    fontFamily: fonts.bodySemi,
    fontSize: 9.5,
  },
  brandMark: {
    marginTop: "auto",
    fontFamily: fonts.monoBold,
    fontSize: 8,
    letterSpacing: 1,
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
  },
  statusRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  statusText: {
    fontFamily: fonts.bodySemi,
    fontSize: 11.5,
    flexShrink: 1,
  },
  replayBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: radius.pill,
    borderWidth: 1,
  },
  replayText: {
    fontFamily: fonts.bodySemi,
    fontSize: 11.5,
  },
});
