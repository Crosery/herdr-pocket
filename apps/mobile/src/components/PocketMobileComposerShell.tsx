/**
 * Unified mobile composer shell, keyboard-frame synchronization, swipe-down keyboard dismiss,
 * quiet single-line progress capsule, gentle 3-dot breathing wait, and feathered streaming text.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as ReactNative from "react-native";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  BREATHING_BOUNCE_MS,
  BREATHING_BOUNCE_PEAK_PT,
  BREATHING_CYCLE_MS,
  BREATHING_DIP_MS,
  BREATHING_MIN_ALPHA,
  BREATHING_REDUCED_ALPHA,
  BREATHING_STAGGER_MS,
  QUIET_PROGRESS_HEIGHT_PT,
  computeBurstFeatheredStream,
  computeComposerKeyboardSync,
  resolveComposerShellLayout,
  shouldDismissComposerKeyboardOnSwipe,
  solveComposerFloatingRectAvoidance,
  type BurstFeatheredStreamResult,
  type ComposerKeyboardSyncInput,
  type ComposerKeyboardSyncState,
  type ComposerShellLayoutResult,
  type FeatheredStreamSegment,
  type OverlayAvoidanceResult,
  type PocketUiRect,
} from "../lib/mobileComposerShellLogic";
import { triggerCommitHaptic } from "../theme/pocketMotion";
import { fonts, radius, space, type Palette } from "../theme/tokens";

export {
  computeBurstFeatheredStream,
  computeComposerKeyboardSync,
  resolveComposerShellLayout,
  shouldDismissComposerKeyboardOnSwipe,
  solveComposerFloatingRectAvoidance,
  type BurstFeatheredStreamResult,
  type ComposerKeyboardSyncInput,
  type ComposerKeyboardSyncState,
  type ComposerShellLayoutResult,
  type FeatheredStreamSegment,
  type OverlayAvoidanceResult,
  type PocketUiRect,
};

const DOT_INDICES = [0, 1, 2] as const;

/** Gentle 3-act breathing wait dots (zero shimmer, stops cleanly on reducedMotion/inactive). */
export const PocketBreathingWaitDots = memo(function PocketBreathingWaitDots({
  color,
  active = true,
  reducedMotion = false,
  testID = "pocket-breathing-dots",
}: {
  color: string;
  active?: boolean;
  reducedMotion?: boolean;
  testID?: string;
}) {
  const RNAnim = (ReactNative as { Animated?: typeof ReactNative.Animated }).Animated;
  const canAnimate = Boolean(
    active &&
      !reducedMotion &&
      RNAnim &&
      typeof RNAnim.Value === "function" &&
      typeof RNAnim.timing === "function" &&
      typeof RNAnim.sequence === "function" &&
      RNAnim.View,
  );
  const dotsRef = useRef<Array<{ y: InstanceType<typeof ReactNative.Animated.Value>; o: InstanceType<typeof ReactNative.Animated.Value> }> | null>(null);
  if (canAnimate && !dotsRef.current && RNAnim) {
    dotsRef.current = DOT_INDICES.map(() => ({ y: new RNAnim.Value(0), o: new RNAnim.Value(1) }));
  }

  useEffect(() => {
    if (!canAnimate || !dotsRef.current || !RNAnim) return;
    let alive = true;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const anims: Array<{ stop?: () => void }> = [];
    const run = () => {
      if (!alive || !dotsRef.current) return;
      for (let i = 0; i < DOT_INDICES.length; i += 1) {
        const start = () => {
          if (!alive || !dotsRef.current) return;
          const d = dotsRef.current[i]!;
          d.y.setValue(0);
          d.o.setValue(1);
          const bounce = RNAnim.sequence([
            RNAnim.timing(d.y, { toValue: BREATHING_BOUNCE_PEAK_PT, duration: BREATHING_BOUNCE_MS / 2, useNativeDriver: true }),
            RNAnim.timing(d.y, { toValue: 0, duration: BREATHING_BOUNCE_MS / 2, useNativeDriver: true }),
          ]);
          const dip = RNAnim.sequence([
            RNAnim.timing(d.o, { toValue: BREATHING_MIN_ALPHA, duration: BREATHING_DIP_MS / 2, useNativeDriver: true }),
            RNAnim.timing(d.o, { toValue: 1, duration: BREATHING_DIP_MS / 2, useNativeDriver: true }),
          ]);
          anims.push(bounce, dip);
          bounce.start();
          timers.push(setTimeout(() => { if (alive) dip.start(); }, BREATHING_BOUNCE_MS));
        };
        if (i === 0) start();
        else timers.push(setTimeout(start, i * BREATHING_STAGGER_MS));
      }
      timers.push(setTimeout(() => { if (alive) run(); }, BREATHING_CYCLE_MS));
    };
    run();
    return () => {
      alive = false;
      timers.forEach(clearTimeout);
      anims.forEach((a) => a.stop?.());
    };
  }, [RNAnim, canAnimate]);

  const AnimView = RNAnim?.View;
  return (
    <View testID={testID} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      {DOT_INDICES.map((idx) => {
        const base = { width: 5.5, height: 5.5, borderRadius: 2.75, backgroundColor: color };
        if (canAnimate && AnimView && dotsRef.current?.[idx]) {
          const d = dotsRef.current[idx]!;
          return <AnimView key={idx} style={[base, { opacity: d.o, transform: [{ translateY: d.y }] }]} />;
        }
        return <View key={idx} style={[base, { opacity: BREATHING_REDUCED_ALPHA }]} />;
      })}
    </View>
  );
});

/** Quiet single-line progress capsule (`<= 1` line collapsed, tap to reveal optional detail). */
export const PocketQuietProgressLine = memo(function PocketQuietProgressLine({
  visible,
  label,
  detail,
  palette: p,
  reducedMotion = false,
  testID = "pocket-quiet-progress-line",
}: {
  visible: boolean;
  label: string;
  detail?: string;
  palette: Palette;
  reducedMotion?: boolean;
  testID?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  if (!visible || !label.trim()) return null;
  const hasDetail = Boolean(detail?.trim());

  return (
    <View testID={testID} style={{ alignItems: "center", marginBottom: space.xs }}>
      <Pressable
        accessibilityRole={hasDetail ? "button" : "text"}
        accessibilityState={hasDetail ? { expanded } : undefined}
        accessibilityLabel={label}
        onPress={hasDetail ? () => { triggerCommitHaptic(reducedMotion); setExpanded((v) => !v); } : undefined}
        style={({ pressed }) => ({
          minHeight: QUIET_PROGRESS_HEIGHT_PT,
          maxWidth: "100%",
          paddingHorizontal: 12,
          borderRadius: radius.pill,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          backgroundColor: pressed && hasDetail ? p.surface3 : p.surface,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: p.divider,
        })}
      >
        <PocketBreathingWaitDots color={p.accentText} active reducedMotion={reducedMotion} />
        <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, fontFamily: fonts.bodySemi, fontSize: 12, color: p.ink }}>
          {label}
        </Text>
        {hasDetail ? (
          <View style={{ transform: [{ rotate: expanded ? "90deg" : "0deg" }] }}>
            <MaterialCommunityIcons name="chevron-right" size={14} color={p.faint} />
          </View>
        ) : null}
      </Pressable>
      {expanded && hasDetail ? (
        <View style={{ marginTop: 4, maxWidth: "100%", paddingHorizontal: 12, paddingVertical: 6, borderRadius: radius.md, backgroundColor: p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider }}>
          <Text numberOfLines={3} style={{ fontFamily: fonts.body, fontSize: 12, lineHeight: 17, color: p.muted }}>
            {detail}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

/** Trailing-fade feathered streaming text component with burst snap (>100 chars -> len-20). */
export const PocketFeatheredText = memo(function PocketFeatheredText({
  text,
  streaming,
  reducedMotion = false,
  color,
  fontSize = 16,
  lineHeight = 24,
  testID = "pocket-feathered-text",
}: {
  text: string;
  streaming: boolean;
  reducedMotion?: boolean;
  color: string;
  fontSize?: number;
  lineHeight?: number;
  testID?: string;
}) {
  const prevSolidRef = useRef(0);
  const prevLenRef = useRef(text.length);
  if (!streaming || text.length < prevLenRef.current) prevSolidRef.current = 0;
  prevLenRef.current = text.length;

  const state = computeBurstFeatheredStream({
    text,
    prevSolidLength: streaming ? prevSolidRef.current : undefined,
    streaming,
    reducedMotion,
  });
  prevSolidRef.current = state.nextSolidLength;

  const baseStyle = { color, fontSize, lineHeight, fontFamily: fonts.body };
  if (!state.isFeathering) {
    return <Text testID={testID} style={baseStyle}>{state.solidText}</Text>;
  }
  return (
    <Text testID={testID} style={baseStyle}>
      {state.solidText}
      {state.tailSegments.map((seg, i) => (
        <Text key={i} testID={`${testID}-tail-${i}`} style={{ color, opacity: seg.opacity }}>
          {seg.text}
        </Text>
      ))}
    </Text>
  );
});

/**
 * Unified mobile composer shell wrapping swipe-down keyboard dismiss, keyboard-frame-sync
 * auxiliary fade/collapse, and quiet single-line progress placement.
 */
export const PocketMobileComposerShell = memo(function PocketMobileComposerShell({
  keyboardOpen,
  keyboardHeight,
  bottomInset = 0,
  swipeToDismiss = true,
  fill = false,
  progressLabel,
  progressDetail,
  palette,
  reducedMotion = false,
  auxiliaryLeading,
  testID = "pocket-mobile-composer-shell",
  style,
  children,
}: {
  keyboardOpen: boolean;
  keyboardHeight: number;
  bottomInset?: number;
  swipeToDismiss?: boolean;
  fill?: boolean;
  progressLabel?: string | null;
  progressDetail?: string | null;
  palette?: Palette;
  reducedMotion?: boolean;
  auxiliaryLeading?: ReactNode;
  testID?: string;
  style?: unknown;
  children: ReactNode;
}) {
  const PanApi = (ReactNative as { PanResponder?: typeof ReactNative.PanResponder }).PanResponder;
  const KeyboardApi = (ReactNative as { Keyboard?: typeof ReactNative.Keyboard }).Keyboard;
  const sync = useMemo(
    () => computeComposerKeyboardSync({ keyboardOpen, keyboardHeight, bottomInset }),
    [bottomInset, keyboardHeight, keyboardOpen],
  );
  const showAux = Boolean(auxiliaryLeading && !sync.auxiliaryCollapsed);
  const shellLayout = useMemo(
    () => resolveComposerShellLayout({ style, fill, hasAuxiliary: showAux }),
    [fill, showAux, style],
  );

  const dismiss = useCallback(() => {
    KeyboardApi?.dismiss?.();
  }, [KeyboardApi]);

  const pan = useMemo(() => {
    if (!swipeToDismiss || !PanApi?.create) return null;
    return PanApi.create({
      onStartShouldSetPanResponder: () => false,
      onMoveShouldSetPanResponder: (_evt, g) => shouldDismissComposerKeyboardOnSwipe(g.dy, g.vy, g.dx),
      onPanResponderRelease: (_evt, g) => {
        if (shouldDismissComposerKeyboardOnSwipe(g.dy, g.vy, g.dx)) dismiss();
      },
    });
  }, [PanApi, dismiss, swipeToDismiss]);

  const contentNode = (
    <View testID={`${testID}-content`} style={shellLayout.contentStyle}>
      {children}
    </View>
  );

  return (
    <View testID={testID} style={[shellLayout.outerBaseStyle, style as never]} {...(pan?.panHandlers ?? {})}>
      {palette && progressLabel ? (
        <PocketQuietProgressLine
          visible
          label={progressLabel}
          detail={progressDetail ?? undefined}
          palette={palette}
          reducedMotion={reducedMotion}
        />
      ) : null}
      {shellLayout.rowStyle ? (
        <View testID={`${testID}-row`} style={shellLayout.rowStyle}>
          {showAux ? (
            <View
              testID={`${testID}-aux-leading`}
              style={{
                opacity: sync.auxiliaryOpacity,
                transform: [{ scale: sync.auxiliaryScale }],
                flexShrink: 0,
              }}
            >
              {auxiliaryLeading}
            </View>
          ) : null}
          {contentNode}
        </View>
      ) : (
        contentNode
      )}
    </View>
  );
});
