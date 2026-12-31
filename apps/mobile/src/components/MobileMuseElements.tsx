/**
 * Tactile mobile interaction & motion components:
 * - `CalmWaitingBubble`: quiet status line in chat; separate legacy pill for non-chat displays
 * - `FloatingLiveStatusPill`: 32pt collision-avoiding floating live status capsule with 0°<->90° spring disclosure
 * - `FeatheredStreamText`: trailing-fade feathered streamer (20-char opacity ramp, burst snap > 100 chars)
 * - `DualLayerLivingAvatar`: ring-free dual-layer crossfade avatar (retainUntilReady, 300ms fade, zero blank frame)
 * - `TactilePressSurface`: zero-relayout tactile press surface (0.95 card / 0.90 primary / 0.85 microIcon)
 * - `SpringMessageActionBar`: spring-pop long-press message quick-action overlay (copy / retry / quote)
 * - `ComposerSwipeDismissSurface`: downward swipe keyboard dismissal wrapper
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as ReactNative from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  AVATAR_CROSSFADE_DURATION_MS,
  CALM_WAITING_CADENCE,
  FLOATING_PILL_CLEARANCE_PT,
  FLOATING_PILL_H_PAD_PT,
  FLOATING_PILL_HEIGHT_PT,
  computeFeatheredStreamState,
  resolveDisclosureAngleDeg,
  resolveTactileSurfaceScale,
  shouldDismissKeyboardOnComposerSwipe,
  solveFloatingPillOffset,
  type TactileSurfaceVariant,
  type UiRect,
} from "../lib/mobileMusePhysics";
import { POCKET_SPRING, triggerCommitHaptic } from "../theme/pocketMotion";
import type { Palette } from "../theme/tokens";

const { View, Pressable, StyleSheet } = ReactNative;
const HAIRLINE = StyleSheet?.hairlineWidth ?? 0.5;
const DOT_INDICES = [0, 1, 2] as const;

type ElementColors = {
  dark: boolean; surface: string; surface2: string; surface3: string; ink: string;
  muted: string; faint: string; divider: string; primary: string; onPrimary: string;
  accentText: string; accentContainer: string; shadow: string; error: string;
};

function resolveElementColors(palette?: Partial<Palette>): ElementColors {
  const dark = Boolean(palette?.dark);
  return {
    dark,
    surface: palette?.surface ?? (dark ? "#16171C" : "#FFFFFF"),
    surface2: palette?.surface2 ?? (dark ? "#1F2027" : "#F4F4F6"),
    surface3: palette?.surface3 ?? (dark ? "#2A2B34" : "#E9EAEE"),
    ink: palette?.ink ?? (dark ? "#F4F5F8" : "#111214"),
    muted: palette?.muted ?? (dark ? "#9A9FAB" : "#686D78"),
    faint: palette?.faint ?? (dark ? "#757B88" : "#8E94A0"),
    divider: palette?.divider ?? (dark ? "#2A2B34" : "#E4E5EA"),
    primary: palette?.primary ?? (dark ? "#F4F5F8" : "#18181B"),
    onPrimary: palette?.onPrimary ?? (dark ? "#0E0F12" : "#FFFFFF"),
    accentText: palette?.accentText ?? (dark ? "#D4D4D8" : "#27272A"),
    accentContainer: palette?.accentContainer ?? (dark ? "#27272A" : "#F4F4F5"),
    shadow: palette?.shadow ?? "#000000",
    error: palette?.error ?? (dark ? "#F87171" : "#DC2626"),
  };
}

const getAnimatedApi = () => (ReactNative as { Animated?: typeof ReactNative.Animated }).Animated;
const getImageComponent = () => (ReactNative as { Image?: typeof ReactNative.Image }).Image;
const getPanResponderApi = () => (ReactNative as { PanResponder?: typeof ReactNative.PanResponder }).PanResponder;
const getKeyboardApi = () => (ReactNative as { Keyboard?: typeof ReactNative.Keyboard }).Keyboard;
const getAppStateApi = () => (ReactNative as { AppState?: typeof ReactNative.AppState }).AppState;
const hasAnimMembers = (a: ReturnType<typeof getAnimatedApi>): a is typeof ReactNative.Animated =>
  Boolean(a && (a as unknown as Record<string, unknown>).Value && (a as unknown as Record<string, unknown>).View);

// ---------------------------------------------------------------------------
// 1. TactilePressSurface
// ---------------------------------------------------------------------------

export interface TactilePressSurfaceProps {
  readonly variant?: TactileSurfaceVariant;
  readonly reducedMotion?: boolean;
  readonly haptic?: boolean;
  readonly disabled?: boolean;
  readonly onPress?: () => void;
  readonly onLongPress?: () => void;
  readonly hitSlop?: number | { top?: number; bottom?: number; left?: number; right?: number };
  readonly accessibilityRole?: "button" | "tab" | "link" | "radio";
  readonly accessibilityLabel?: string;
  readonly accessibilityHint?: string;
  readonly accessibilityState?: Record<string, unknown>;
  readonly testID?: string;
  readonly style?: unknown;
  readonly children?: ReactNode;
}

export const TactilePressSurface = memo(function TactilePressSurface({
  variant = "card", reducedMotion = false, haptic = true, disabled = false,
  onPress, onLongPress, hitSlop, accessibilityRole = "button",
  accessibilityLabel, accessibilityHint, accessibilityState, testID, style, children,
}: TactilePressSurfaceProps) {
  const handlePress = useCallback(() => {
    if (disabled) return;
    triggerCommitHaptic(reducedMotion, haptic);
    onPress?.();
  }, [disabled, haptic, onPress, reducedMotion]);

  const handleLongPress = useCallback(() => {
    if (disabled || !onLongPress) return;
    triggerCommitHaptic(reducedMotion, haptic);
    onLongPress();
  }, [disabled, haptic, onLongPress, reducedMotion]);

  return (
    <Pressable
      testID={testID}
      disabled={disabled}
      hitSlop={hitSlop}
      accessibilityRole={accessibilityRole}
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      accessibilityState={accessibilityState as never}
      onPress={onPress ? handlePress : undefined}
      onLongPress={onLongPress ? handleLongPress : undefined}
      style={({ pressed }) => [
        style as never,
        { transform: [{ scale: resolveTactileSurfaceScale(variant, pressed && !disabled, reducedMotion) }], opacity: disabled ? 0.5 : pressed ? 0.92 : 1 },
      ]}
    >
      {children}
    </Pressable>
  );
});

// ---------------------------------------------------------------------------
// 2. CalmWaitingBubble (68x44 pill, 3x8pt dots, 6pt gap, 1950ms 3-act cycle)
// ---------------------------------------------------------------------------

export interface CalmWaitingBubbleProps {
  readonly appearance?: "status" | "pill";
  readonly palette?: Partial<Palette>;
  readonly reducedMotion?: boolean;
  readonly active?: boolean;
  readonly accessibilityLabel?: string;
  readonly testID?: string;
}

/** Waiting is not evidence of work. No fake activity, timers, animated dots or extra bubble. */
export const CalmWaitingBubble = memo(function CalmWaitingBubble(props: CalmWaitingBubbleProps) {
  if (props.appearance !== "status") return <WaitingPill {...props} />;
  const { active = true, accessibilityLabel = "等待回复", testID = "calm-waiting-bubble" } = props;
  if (!active) return null;
  const { muted } = resolveElementColors(props.palette);
  return (
    <View testID={testID} accessible accessibilityLiveRegion="polite" accessibilityLabel={accessibilityLabel}
      style={{ flexDirection: "row", alignItems: "center", gap: 7, minHeight: 28, paddingHorizontal: 2 }}>
      <MaterialCommunityIcons name="clock-outline" color={muted} size={14} accessible={false} />
      <Text style={{ color: muted, fontSize: 13, lineHeight: 20 }}>{accessibilityLabel}</Text>
    </View>
  );
});

const WaitingPill = memo(function WaitingPill({
  palette, reducedMotion = false, active = true, accessibilityLabel = "正在等待回复", testID = "calm-waiting-bubble",
}: CalmWaitingBubbleProps) {
  const pal = resolveElementColors(palette);
  const RNAnim = getAnimatedApi();
  const AppStateApi = getAppStateApi();
  const [appActive, setAppActive] = useState(() => !AppStateApi?.currentState || AppStateApi.currentState === "active");

  useEffect(() => {
    if (!AppStateApi || typeof AppStateApi.addEventListener !== "function") return;
    const sub = AppStateApi.addEventListener("change", (next) => setAppActive(next === "active"));
    return () => sub?.remove?.();
  }, [AppStateApi]);

  const canAnimate = Boolean(
    active && appActive && !reducedMotion && hasAnimMembers(RNAnim) && typeof RNAnim.timing === "function" && typeof RNAnim.sequence === "function",
  );
  const dotsRef = useRef<Array<{ y: InstanceType<typeof ReactNative.Animated.Value>; o: InstanceType<typeof ReactNative.Animated.Value> }> | null>(null);
  if (canAnimate && !dotsRef.current && RNAnim) {
    dotsRef.current = DOT_INDICES.map(() => ({ y: new RNAnim.Value(0), o: new RNAnim.Value(1) }));
  }

  useEffect(() => {
    if (!canAnimate || !dotsRef.current || !RNAnim) return;
    let alive = true;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const runningAnims: Array<{ stop?: () => void }> = [];

    const runCycle = () => {
      if (!alive || !dotsRef.current) return;
      const startDot = (idx: number) => {
        if (!alive || !dotsRef.current) return;
        const dot = dotsRef.current[idx]!;
        dot.y.setValue(0);
        dot.o.setValue(CALM_WAITING_CADENCE.alphaMax);
        const bounce = RNAnim.sequence([
          RNAnim.timing(dot.y, { toValue: CALM_WAITING_CADENCE.bouncePeakPt, duration: CALM_WAITING_CADENCE.bounceRiseMs, useNativeDriver: true }),
          RNAnim.timing(dot.y, { toValue: 0, duration: CALM_WAITING_CADENCE.bounceFallMs, useNativeDriver: true }),
        ]);
        const dip = RNAnim.sequence([
          RNAnim.timing(dot.o, { toValue: CALM_WAITING_CADENCE.alphaMin, duration: CALM_WAITING_CADENCE.alphaDipDownMs, useNativeDriver: true }),
          RNAnim.timing(dot.o, { toValue: CALM_WAITING_CADENCE.alphaMax, duration: CALM_WAITING_CADENCE.alphaDipUpMs, useNativeDriver: true }),
        ]);
        runningAnims.push(bounce, dip);
        bounce.start();
        timers.push(setTimeout(() => { if (alive) dip.start(); }, CALM_WAITING_CADENCE.bounceDurationMs));
      };
      for (let i = 0; i < DOT_INDICES.length; i += 1) {
        const delayMs = i * CALM_WAITING_CADENCE.staggerMs;
        if (delayMs === 0) startDot(i);
        else timers.push(setTimeout(() => startDot(i), delayMs));
      }
      timers.push(setTimeout(() => { if (alive) runCycle(); }, CALM_WAITING_CADENCE.cycleMs));
    };

    runCycle();
    return () => {
      alive = false;
      for (const t of timers) clearTimeout(t);
      for (const a of runningAnims) a.stop?.();
      if (dotsRef.current) {
        for (const d of dotsRef.current) { d.y.setValue(0); d.o.setValue(CALM_WAITING_CADENCE.reducedMotionOpacity); }
      }
    };
  }, [RNAnim, canAnimate]);

  const AnimView = hasAnimMembers(RNAnim) ? RNAnim.View : undefined;
  return (
    <View
      testID={testID}
      accessibilityLiveRegion="polite"
      accessibilityLabel={accessibilityLabel}
      style={{
        alignSelf: "flex-start", width: CALM_WAITING_CADENCE.pillWidthPt, height: CALM_WAITING_CADENCE.pillHeightPt,
        borderRadius: CALM_WAITING_CADENCE.pillHeightPt / 2, backgroundColor: pal.surface2, borderWidth: HAIRLINE,
        borderColor: pal.divider, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: CALM_WAITING_CADENCE.dotGapPt,
      }}
    >
      {DOT_INDICES.map((idx) => {
        const dotStyle = { width: CALM_WAITING_CADENCE.dotSizePt, height: CALM_WAITING_CADENCE.dotSizePt, borderRadius: CALM_WAITING_CADENCE.dotSizePt / 2, backgroundColor: pal.muted };
        if (canAnimate && AnimView && dotsRef.current?.[idx]) {
          const dot = dotsRef.current[idx]!;
          return <AnimView key={idx} testID={`${testID}-dot-${idx}`} style={[dotStyle, { opacity: dot.o, transform: [{ translateY: dot.y }] }]} />;
        }
        return <View key={idx} testID={`${testID}-dot-${idx}`} style={[dotStyle, { opacity: CALM_WAITING_CADENCE.reducedMotionOpacity }]} />;
      })}
    </View>
  );
});

// ---------------------------------------------------------------------------
// 3. FloatingLiveStatusPill (32pt capsule, rect-collision avoidance, 0°<->90° spring)
// ---------------------------------------------------------------------------

export interface FloatingLiveStatusPillProps {
  readonly visible: boolean;
  readonly label: string;
  readonly detail?: string;
  readonly iconName?: string;
  readonly expanded?: boolean;
  readonly onToggleExpanded?: () => void;
  readonly onPress?: () => void;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly pillWidth?: number;
  readonly safeTop?: number;
  readonly safeBottom?: number;
  readonly preferredAnchor?: "top" | "bottom";
  readonly preferredY?: number;
  readonly reservedRects: readonly UiRect[];
  readonly palette?: Partial<Palette>;
  readonly reducedMotion?: boolean;
  readonly testID?: string;
}

export const FloatingLiveStatusPill = memo(function FloatingLiveStatusPill({
  visible, label, detail, iconName = "layers-outline", expanded: controlledExpanded, onToggleExpanded, onPress,
  viewportWidth, viewportHeight, pillWidth, safeTop = 0, safeBottom = 0, preferredAnchor = "top", preferredY,
  reservedRects, palette, reducedMotion = false, testID = "floating-live-status-pill",
}: FloatingLiveStatusPillProps) {
  const pal = resolveElementColors(palette);
  const [internalExpanded, setInternalExpanded] = useState(false);
  const expanded = controlledExpanded ?? internalExpanded;
  const RNAnim = getAnimatedApi();
  const angleDeg = resolveDisclosureAngleDeg(expanded);

  const rotValRef = useRef<InstanceType<typeof ReactNative.Animated.Value> | null>(null);
  if (!rotValRef.current && hasAnimMembers(RNAnim)) rotValRef.current = new RNAnim.Value(angleDeg);

  useEffect(() => {
    const val = rotValRef.current;
    if (!val || !RNAnim) return;
    if (reducedMotion || typeof RNAnim.spring !== "function") { val.setValue(angleDeg); return; }
    const anim = RNAnim.spring(val, { toValue: angleDeg, stiffness: POCKET_SPRING.snappy.stiffness, damping: POCKET_SPRING.snappy.damping, mass: POCKET_SPRING.snappy.mass, useNativeDriver: true });
    anim.start();
    return () => anim.stop?.();
  }, [RNAnim, angleDeg, reducedMotion]);

  const solved = useMemo(
    () => solveFloatingPillOffset({ viewportWidth, viewportHeight, pillWidth, pillHeight: FLOATING_PILL_HEIGHT_PT, clearance: FLOATING_PILL_CLEARANCE_PT, safeTop, safeBottom, preferredAnchor, preferredY, reservedRects }),
    [pillWidth, preferredAnchor, preferredY, reservedRects, safeBottom, safeTop, viewportHeight, viewportWidth],
  );

  const handlePress = useCallback(() => {
    if (onToggleExpanded) onToggleExpanded();
    else if (detail) setInternalExpanded((v) => !v);
    onPress?.();
  }, [detail, onPress, onToggleExpanded]);

  if (!visible || !label.trim()) return null;

  const AnimView = hasAnimMembers(RNAnim) ? RNAnim.View : undefined;
  const interpolatedDeg = !reducedMotion && rotValRef.current && typeof rotValRef.current.interpolate === "function"
    ? rotValRef.current.interpolate({ inputRange: [0, 90], outputRange: ["0deg", "90deg"] })
    : `${angleDeg}deg`;
  const hasDisclosure = Boolean(detail || onToggleExpanded);
  const maxCardWidth = Math.max(160, Math.min(320, viewportWidth - FLOATING_PILL_H_PAD_PT * 2));

  return (
    <View testID={`${testID}-container`} pointerEvents="box-none" style={{ position: "absolute", left: FLOATING_PILL_H_PAD_PT, right: FLOATING_PILL_H_PAD_PT, top: solved.top, alignItems: "center", zIndex: 30 }}>
      <TactilePressSurface
        testID={testID} variant="card" reducedMotion={reducedMotion} onPress={handlePress}
        accessibilityRole="button" accessibilityState={hasDisclosure ? { expanded } : undefined} accessibilityLabel={label}
        style={{
          height: FLOATING_PILL_HEIGHT_PT, maxWidth: maxCardWidth, paddingHorizontal: FLOATING_PILL_H_PAD_PT,
          borderRadius: FLOATING_PILL_HEIGHT_PT / 2, flexDirection: "row", alignItems: "center", gap: 6,
          backgroundColor: pal.surface, borderWidth: 1, borderColor: pal.divider, shadowColor: pal.shadow,
          shadowOpacity: pal.dark ? 0.24 : 0.09, shadowRadius: 8, shadowOffset: { width: 0, height: 2 }, elevation: pal.dark ? 0 : 2,
        }}
      >
        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: pal.primary, flexShrink: 0 }} />
        <MaterialCommunityIcons name={iconName as never} size={14} color={pal.muted} />
        <Text numberOfLines={1} style={{ flexShrink: 1, color: pal.ink, fontSize: 12.5, fontFamily: "Nunito_600SemiBold" }}>{label}</Text>
        {hasDisclosure ? (
          AnimView ? (
            <AnimView testID={`${testID}-chevron`} style={{ transform: [{ rotate: interpolatedDeg }] }}>
              <MaterialCommunityIcons name="chevron-right" size={14} color={pal.faint} />
            </AnimView>
          ) : (
            <View testID={`${testID}-chevron`} style={{ transform: [{ rotate: `${angleDeg}deg` }] }}>
              <MaterialCommunityIcons name="chevron-right" size={14} color={pal.faint} />
            </View>
          )
        ) : null}
      </TactilePressSurface>
      {expanded && detail ? (
        <View testID={`${testID}-detail`} style={{ marginTop: 6, maxWidth: maxCardWidth, paddingHorizontal: FLOATING_PILL_H_PAD_PT, paddingVertical: 8, borderRadius: 12, backgroundColor: pal.surface, borderWidth: 1, borderColor: pal.divider, shadowColor: pal.shadow, shadowOpacity: pal.dark ? 0.22 : 0.08, shadowRadius: 8, shadowOffset: { width: 0, height: 2 } }}>
          <Text numberOfLines={3} style={{ color: pal.muted, fontSize: 12, lineHeight: 17, fontFamily: "Nunito_400Regular" }}>{detail}</Text>
        </View>
      ) : null}
    </View>
  );
});

// ---------------------------------------------------------------------------
// 4. FeatheredStreamText (solid prefix + trailing <=20 char fading segments)
// ---------------------------------------------------------------------------

export interface FeatheredStreamTextProps {
  readonly text: string;
  readonly streaming: boolean;
  readonly reducedMotion?: boolean;
  readonly palette?: Partial<Palette>;
  readonly style?: Record<string, unknown>;
  readonly testID?: string;
}

export const FeatheredStreamText = memo(function FeatheredStreamText({
  text, streaming, reducedMotion = false, palette, style, testID = "feathered-stream-text",
}: FeatheredStreamTextProps) {
  const pal = resolveElementColors(palette);
  const prevSolidRef = useRef(0);
  const prevLenRef = useRef(text.length);
  if (!streaming || text.length < prevLenRef.current) prevSolidRef.current = 0;
  prevLenRef.current = text.length;

  const state = computeFeatheredStreamState({ targetText: text, prevSolidLength: streaming ? prevSolidRef.current : undefined, streaming, reducedMotion });
  prevSolidRef.current = state.nextSolidLength;

  const baseStyle = { color: pal.ink, fontSize: 16, lineHeight: 24, fontFamily: "Nunito_400Regular", ...(style ?? {}) };
  if (!state.isFeathering) return <Text testID={testID} style={baseStyle}>{state.solidText}</Text>;
  return (
    <Text testID={testID} style={baseStyle}>
      {state.solidText}
      {state.featheredTail.map((seg, idx) => (
        <Text key={idx} testID={`${testID}-tail-${idx}`} style={{ opacity: seg.opacity, color: baseStyle.color }}>{seg.text}</Text>
      ))}
    </Text>
  );
});

// ---------------------------------------------------------------------------
// 5. DualLayerLivingAvatar (retainUntilReady, 300ms fade, ZERO outer ring)
// ---------------------------------------------------------------------------

export interface DualLayerLivingAvatarProps {
  readonly layerKey: string;
  readonly size: number;
  readonly reducedMotion?: boolean;
  readonly source?: unknown;
  readonly onReady?: () => void;
  readonly children?: ReactNode;
  readonly testID?: string;
}

interface AvatarLayerRecord { readonly key: string; readonly source?: unknown; readonly node?: ReactNode; }

export const DualLayerLivingAvatar = memo(function DualLayerLivingAvatar({
  layerKey, size, reducedMotion = false, source, onReady, children, testID = "dual-layer-living-avatar",
}: DualLayerLivingAvatarProps) {
  const RNAnim = getAnimatedApi();
  const RNImage = getImageComponent();
  const [established, setEstablished] = useState<AvatarLayerRecord>(() => ({ key: layerKey, source, node: children }));
  const [incoming, setIncoming] = useState<AvatarLayerRecord | null>(null);
  const [incomingReady, setIncomingReady] = useState(false);

  const fadeValRef = useRef<InstanceType<typeof ReactNative.Animated.Value> | null>(null);
  if (!fadeValRef.current && hasAnimMembers(RNAnim)) fadeValRef.current = new RNAnim.Value(0);

  const latestPropsRef = useRef({ layerKey, source, children, onReady });
  latestPropsRef.current = { layerKey, source, children, onReady };
  const incomingRef = useRef<AvatarLayerRecord | null>(null);
  incomingRef.current = incoming;

  const latestSameKeyNode = established.key === layerKey ? children : established.node;
  const latestSameKeySource = established.key === layerKey ? source : established.source;
  const incomingKey = incoming?.key ?? null;

  useEffect(() => {
    const latest = latestPropsRef.current;
    if (layerKey === established.key) {
      if (incomingRef.current !== null) {
        setIncoming(null);
        setIncomingReady(false);
      }
      return;
    }
    if (reducedMotion || !hasAnimMembers(RNAnim) || typeof RNAnim.timing !== "function") {
      setEstablished({ key: layerKey, source: latest.source, node: latest.children });
      setIncoming(null);
      setIncomingReady(false);
      latest.onReady?.();
      return;
    }
    if (incomingRef.current?.key === layerKey) return;
    fadeValRef.current?.setValue(0);
    setIncoming({ key: layerKey, source: latest.source, node: latest.children });
    setIncomingReady(latest.source === undefined);
  }, [RNAnim, established.key, layerKey, reducedMotion]);

  useEffect(() => {
    if (!incomingKey || !incomingReady || !RNAnim || !fadeValRef.current) return;
    let alive = true;
    let finished = false;
    const anim = RNAnim.timing(fadeValRef.current, { toValue: 1, duration: AVATAR_CROSSFADE_DURATION_MS, useNativeDriver: true });
    anim.start(() => {
      finished = true;
      if (!alive) return;
      const settled = incomingRef.current;
      const latest = latestPropsRef.current;
      if (settled && settled.key === incomingKey) {
        setEstablished({
          key: settled.key,
          source: settled.key === latest.layerKey ? latest.source : settled.source,
          node: settled.key === latest.layerKey ? latest.children : settled.node,
        });
      }
      setIncoming(null);
      setIncomingReady(false);
      latest.onReady?.();
    });
    return () => {
      alive = false;
      if (!finished) anim.stop?.();
    };
  }, [RNAnim, incomingKey, incomingReady]);

  const handleIncomingImageLoad = useCallback(() => setIncomingReady(true), []);
  const layerFill = { width: size, height: size, borderRadius: size / 2, overflow: "hidden" as const };
  const absFill = StyleSheet?.absoluteFill ?? { position: "absolute" as const, top: 0, right: 0, bottom: 0, left: 0 };
  const AnimView = hasAnimMembers(RNAnim) ? RNAnim.View : undefined;

  const renderLayerContent = (layerSource: unknown, layerNode: ReactNode, onLoad?: () => void) =>
    layerSource !== undefined && RNImage
      ? <RNImage source={layerSource as never} resizeMode="cover" fadeDuration={0} onLoad={onLoad} style={layerFill} />
      : (layerNode ?? null);

  const incomingSource = incoming && incoming.key === layerKey ? source : incoming?.source;
  const incomingNode = incoming && incoming.key === layerKey ? children : incoming?.node;

  return (
    <View testID={testID} style={{ width: size, height: size, borderRadius: size / 2, borderWidth: 0, overflow: "hidden", alignItems: "center", justifyContent: "center" }}>
      <View testID={`${testID}-established`} style={layerFill}>{renderLayerContent(latestSameKeySource, latestSameKeyNode)}</View>
      {incoming ? (
        AnimView && fadeValRef.current ? (
          <AnimView testID={`${testID}-incoming`} style={[absFill, layerFill, { opacity: fadeValRef.current }]}>
            {renderLayerContent(incomingSource, incomingNode, handleIncomingImageLoad)}
          </AnimView>
        ) : (
          <View testID={`${testID}-incoming`} style={[absFill, layerFill]}>
            {renderLayerContent(incomingSource, incomingNode, handleIncomingImageLoad)}
          </View>
        )
      ) : null}
    </View>
  );
});

// ---------------------------------------------------------------------------
// 6. SpringMessageActionBar (spring-pop quick-action bar: copy / retry / quote)
// ---------------------------------------------------------------------------

export interface SpringMessageActionBarProps {
  readonly visible: boolean;
  readonly onCopy?: () => void;
  readonly onRetry?: () => void;
  readonly onQuote?: () => void;
  readonly onDismiss?: () => void;
  readonly copied?: boolean;
  readonly palette?: Partial<Palette>;
  readonly reducedMotion?: boolean;
  readonly align?: "left" | "right";
  readonly testID?: string;
}

export const SpringMessageActionBar = memo(function SpringMessageActionBar({
  visible, onCopy, onRetry, onQuote, onDismiss, copied = false, palette, reducedMotion = false, align = "left", testID = "spring-message-action-bar",
}: SpringMessageActionBarProps) {
  const pal = resolveElementColors(palette);
  const RNAnim = getAnimatedApi();
  const popValRef = useRef<InstanceType<typeof ReactNative.Animated.Value> | null>(null);
  if (!popValRef.current && hasAnimMembers(RNAnim)) popValRef.current = new RNAnim.Value(reducedMotion ? 1 : 0);

  useEffect(() => {
    const val = popValRef.current;
    if (!visible || !val || !RNAnim) return;
    if (reducedMotion || typeof RNAnim.spring !== "function") { val.setValue(1); return; }
    val.setValue(0);
    const anim = RNAnim.spring(val, { toValue: 1, stiffness: POCKET_SPRING.pressCard.stiffness, damping: POCKET_SPRING.pressCard.damping, mass: POCKET_SPRING.pressCard.mass, useNativeDriver: true });
    anim.start();
    return () => anim.stop?.();
  }, [RNAnim, reducedMotion, visible]);

  if (!visible) return null;

  const actions: Array<{ key: "copy" | "retry" | "quote"; label: string; icon: string; onPress: () => void; active?: boolean }> = [];
  if (onCopy) actions.push({ key: "copy", label: copied ? "已复制" : "复制", icon: copied ? "check" : "content-copy", onPress: onCopy, active: copied });
  if (onRetry) actions.push({ key: "retry", label: "重试", icon: "refresh", onPress: onRetry });
  if (onQuote) actions.push({ key: "quote", label: "引用", icon: "format-quote-open", onPress: onQuote });
  if (actions.length === 0) return null;

  const AnimView = hasAnimMembers(RNAnim) ? RNAnim.View : undefined;
  const barStyle = {
    alignSelf: align === "right" ? ("flex-end" as const) : ("flex-start" as const),
    flexDirection: "row" as const, alignItems: "center" as const, gap: 4, paddingHorizontal: 6, paddingVertical: 4,
    borderRadius: 999, backgroundColor: pal.surface, borderWidth: 1, borderColor: pal.divider, shadowColor: pal.shadow,
    shadowOpacity: pal.dark ? 0.28 : 0.1, shadowRadius: 10, shadowOffset: { width: 0, height: 3 }, elevation: pal.dark ? 0 : 3,
  };

  const content = (
    <>
      {actions.map((act) => (
        <TactilePressSurface
          key={act.key} testID={`${testID}-${act.key}`} variant="microIcon" reducedMotion={reducedMotion} accessibilityLabel={act.label}
          onPress={() => { act.onPress(); if (act.key !== "copy") onDismiss?.(); }}
          style={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 30, paddingHorizontal: 9, borderRadius: 999, backgroundColor: act.active ? pal.accentContainer : pal.surface2 }}
        >
          <MaterialCommunityIcons name={act.icon as never} size={13.5} color={act.active ? pal.accentText : pal.ink} />
          <Text style={{ fontSize: 12, fontFamily: "Nunito_600SemiBold", color: act.active ? pal.accentText : pal.ink }}>{act.label}</Text>
        </TactilePressSurface>
      ))}
      {onDismiss ? (
        <TactilePressSurface testID={`${testID}-dismiss`} variant="microIcon" reducedMotion={reducedMotion} accessibilityLabel="关闭快捷操作" onPress={onDismiss} style={{ width: 28, height: 28, borderRadius: 14, alignItems: "center", justifyContent: "center" }}>
          <MaterialCommunityIcons name="close" size={14} color={pal.faint} />
        </TactilePressSurface>
      ) : null}
    </>
  );

  if (AnimView && popValRef.current && !reducedMotion && typeof popValRef.current.interpolate === "function") {
    const scale = popValRef.current.interpolate({ inputRange: [0, 1], outputRange: [0.92, 1] });
    return <AnimView testID={testID} style={[barStyle, { opacity: popValRef.current, transform: [{ scale }] }]}>{content}</AnimView>;
  }
  return <View testID={testID} style={barStyle}>{content}</View>;
});

// ---------------------------------------------------------------------------
// 7. ComposerSwipeDismissSurface (swipe-down gesture dismisses soft keyboard)
// ---------------------------------------------------------------------------

export interface ComposerSwipeDismissSurfaceProps {
  readonly enabled?: boolean;
  readonly style?: unknown;
  readonly testID?: string;
  readonly children?: ReactNode;
}

export const ComposerSwipeDismissSurface = memo(function ComposerSwipeDismissSurface({
  enabled = true, style, testID, children,
}: ComposerSwipeDismissSurfaceProps) {
  const PanApi = getPanResponderApi();
  const responder = useMemo(() => {
    if (!enabled || !PanApi || typeof PanApi.create !== "function") return null;
    return PanApi.create({
      onStartShouldSetPanResponder: () => false,
      onMoveShouldSetPanResponder: (_evt, g) => shouldDismissKeyboardOnComposerSwipe(g.dy, g.vy, g.dx),
      onPanResponderRelease: (_evt, g) => { if (shouldDismissKeyboardOnComposerSwipe(g.dy, g.vy, g.dx)) getKeyboardApi()?.dismiss?.(); },
    });
  }, [PanApi, enabled]);

  return <View testID={testID} style={style as never} {...(responder?.panHandlers ?? {})}>{children}</View>;
});
