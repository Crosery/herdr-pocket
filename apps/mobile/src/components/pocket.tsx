/**
 * The app's own controls, in place of stock Material looks: pink pill buttons,
 * choice chips, a segmented switch, bottom sheets, dialogs, an action sheet, a
 * search box, a progress bar, a check box and the platform spinner. Every
 * pressable is at least 44 pt tall (or reaches it with hitSlop) and keeps its
 * accessibility role, label and state.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import {
  ActivityIndicator,
  Animated,
  Easing,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  TextInput,
  useWindowDimensions,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type StyleProp,
  type TextInputProps,
  type ViewStyle,
} from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { sharedIosModalCoordinator } from "../lib/iosModalCoordinator";
import { usePalette } from "../theme/theme";
import { fonts, radius, space, type Palette } from "../theme/tokens";
import { horizontalPad } from "../lib/layoutMetrics";
import {
  SHEET_SWIPE_DEFAULT_HEIGHT_PX,
  canStartSheetSwipeDown,
  clampSheetDragOffset,
  shouldDismissSheetSwipe,
} from "../lib/sheetSwipe";
import { useKeyboardState } from "../lib/useKeyboardState";

const SHEET_DISMISS_FALLBACK_EXTRA_MS = 120;

let nextIosModalSlotId = 1;

/**
 * Serializes native `<Modal>` presentation on iOS so two modals (`PocketSheet` + `PocketDialog`
 * or sheet-to-sheet handoff) never overlap in UIKit's `RCTModalHostViewController` stack.
 */
function useSerializedModalVisible(visible: boolean): { modalVisible: boolean; onNativeDismiss: () => void } {
  const isIos = Platform.OS === "ios";
  const slotIdRef = useRef<number | null>(null);
  if (slotIdRef.current === null) {
    slotIdRef.current = nextIosModalSlotId++;
  }
  const [granted, setGranted] = useState<boolean>(() => !isIos && visible);

  useEffect(() => {
    if (!isIos) {
      setGranted(visible);
      return;
    }
    const id = slotIdRef.current!;
    if (!visible) {
      setGranted(false);
      sharedIosModalCoordinator.release(id, false);
      return;
    }
    let alive = true;
    sharedIosModalCoordinator.request(id, () => {
      if (alive) setGranted(true);
      else sharedIosModalCoordinator.release(id, true);
    });
    return () => {
      alive = false;
      sharedIosModalCoordinator.release(id, false);
    };
  }, [isIos, visible]);

  const onNativeDismiss = useCallback(() => {
    if (isIos && slotIdRef.current !== null) {
      sharedIosModalCoordinator.release(slotIdRef.current, true);
    }
  }, [isIos]);

  return { modalVisible: visible && granted, onNativeDismiss };
}
import { CuteIcon } from "./icons";
import { PocketKeyboardAvoidingView } from "./PocketKeyboardAvoidingView";
import { IconTile } from "./ui";

export type PocketIcon = ComponentProps<typeof MaterialCommunityIcons>["name"];

/** The platform's own spinner (iOS takes only two sizes), in the app's pink. */
export function PocketSpinner({ size = 18, color, style }: { size?: number; color?: string; style?: StyleProp<ViewStyle> }) {
  const p = usePalette();
  const s = Platform.OS === "ios" ? (size >= 28 ? "large" : "small") : size;
  return <ActivityIndicator size={s} color={color ?? p.accentText} style={style} />;
}

export type ButtonVariant = "primary" | "soft" | "ghost" | "danger" | "text";
export type ButtonSize = "sm" | "md" | "lg";

function buttonLook(p: Palette, v: ButtonVariant, danger: boolean): { bg: string; pressed: string; fg: string; border?: string } {
  if (danger && v === "text") return { bg: "transparent", pressed: p.errorContainer, fg: p.error };
  switch (v) {
    case "primary":
      return danger
        ? { bg: p.dark ? "#DC2626" : p.error, pressed: p.dark ? "#EF4444" : p.errorPressed, fg: "#FFFFFF" }
        : { bg: p.primary, pressed: p.primaryPressed, fg: p.onPrimary };
    case "soft":
      return { bg: p.accentContainer, pressed: p.accentPressed, fg: p.accentText, border: p.dark ? undefined : p.accentBorder };
    case "ghost":
      return { bg: p.surface, pressed: p.surface3, fg: p.ink, border: p.divider };
    case "danger":
      return { bg: p.errorContainer, pressed: p.errorPressed, fg: p.error, border: p.dark ? undefined : p.errorBorder };
    default:
      return { bg: "transparent", pressed: p.surface3, fg: p.accentText };
  }
}

const SIZES: Record<ButtonSize, { h: number; px: number; font: number; icon: number }> = {
  sm: { h: 36, px: 13, font: 13, icon: 16 },
  md: { h: 44, px: 18, font: 14.5, icon: 18 },
  lg: { h: 50, px: 22, font: 16, icon: 20 },
};

/**
 * Pill button. `primary` is the one main action of a screen, `soft` a pink
 * helper, `ghost` a quiet outlined one, `danger` a destructive one, `text` a
 * bare link-like action. `danger` also turns `primary` and `text` red.
 */
export function PocketButton({
  children,
  onPress,
  onLongPress,
  variant = "primary",
  size = "md",
  icon,
  lead,
  loading,
  disabled,
  danger,
  block,
  grow,
  a11y,
  style,
}: {
  children: ReactNode;
  onPress?: () => void;
  onLongPress?: () => void;
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: PocketIcon;
  lead?: ReactNode;
  loading?: boolean;
  disabled?: boolean;
  danger?: boolean;
  /** Full width of its column. */
  block?: boolean;
  /** Share a row with its siblings (flex: 1). */
  grow?: boolean;
  a11y?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const p = usePalette();
  const look = buttonLook(p, variant, !!danger || variant === "danger");
  const sz = SIZES[size];
  const off = disabled || loading;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={a11y ?? (typeof children === "string" ? children : undefined)}
      accessibilityState={{ disabled: !!disabled, busy: !!loading }}
      disabled={off}
      onPress={onPress}
      onLongPress={onLongPress}
      hitSlop={size === "sm" ? 4 : 0}
      style={({ pressed }) => [
        {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 7,
          minHeight: sz.h,
          paddingHorizontal: variant === "text" ? Math.max(8, sz.px - 6) : sz.px,
          borderRadius: radius.pill,
          backgroundColor: pressed ? look.pressed : look.bg,
          borderWidth: look.border ? 1 : 0,
          borderColor: look.border,
          opacity: disabled ? 0.45 : 1,
          transform: [{ scale: pressed ? 0.96 : 1 }],
          // Unset: full width in a column (like the stock button it replaces), content width in a row.
          alignSelf: block ? "stretch" : undefined,
        },
        variant === "primary" && !off && !p.dark ? { shadowColor: p.shadow, shadowOpacity: 0.28, shadowRadius: 10, shadowOffset: { width: 0, height: 4 }, elevation: 2 } : null,
        grow ? { flex: 1 } : null,
        style,
      ]}
    >
      {loading ? <PocketSpinner size={sz.icon} color={look.fg} /> : icon ? <MaterialCommunityIcons name={icon} size={sz.icon} color={look.fg} /> : lead}
      <Text numberOfLines={1} style={{ color: look.fg, fontFamily: fonts.bodyBold, fontSize: sz.font, flexShrink: 1 }}>
        {children}
      </Text>
    </Pressable>
  );
}

/** A pill to pick one of a few choices (radio), or to toggle one of many (`multi`). */
export function PocketChip({
  on,
  label,
  onPress,
  lead,
  icon,
  a11y,
  disabled,
  multi,
  trailing,
  maxWidth = 220,
  mono,
}: {
  on: boolean;
  label: string;
  onPress: () => void;
  lead?: ReactNode;
  icon?: PocketIcon;
  a11y?: string;
  disabled?: boolean;
  multi?: boolean;
  trailing?: ReactNode;
  maxWidth?: number;
  mono?: boolean;
}) {
  const p = usePalette();
  const hasLead = !!lead || !!icon;
  return (
    <Pressable
      accessibilityRole={multi ? "checkbox" : "radio"}
      accessibilityState={{ checked: on, disabled: !!disabled }}
      accessibilityLabel={a11y ?? label}
      disabled={disabled}
      onPress={onPress}
      hitSlop={{ top: 2, bottom: 2 }}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        minHeight: 40,
        paddingLeft: hasLead ? 8 : 14,
        paddingRight: 14,
        borderRadius: radius.pill,
        borderWidth: 1,
        borderColor: on ? p.accentText : p.divider,
        backgroundColor: on ? p.accentContainer : pressed ? p.surface3 : p.surface,
        opacity: disabled ? 0.5 : 1,
      })}
    >
      {icon ? <MaterialCommunityIcons name={icon} size={17} color={on ? p.accentText : p.muted} /> : lead}
      {multi && on && !hasLead ? <CuteIcon name="check" size={14} color={p.accentText} strokeWidth={2.6} /> : null}
      <Text numberOfLines={1} style={{ maxWidth, color: p.ink, fontFamily: mono ? fonts.mono : on ? fonts.bodyBold : fonts.bodySemi, fontSize: mono ? 13 : 13.5 }}>
        {label}
      </Text>
      {trailing}
    </Pressable>
  );
}

export function PocketChips({ children, multi, style }: { children: ReactNode; multi?: boolean; style?: StyleProp<ViewStyle> }) {
  return (
    <View accessibilityRole={multi ? undefined : "radiogroup"} style={[{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }, style]}>
      {children}
    </View>
  );
}

export interface Segment<T extends string> {
  value: T;
  label: string;
  icon?: PocketIcon;
  a11y?: string;
}

/** Two to four equal segments in a soft pink track; the chosen one is a raised white pill. */
export function PocketSegmented<T extends string>({
  value,
  onChange,
  segments,
  style,
  compact,
}: {
  value: T;
  onChange: (v: T) => void;
  segments: Segment<T>[];
  style?: StyleProp<ViewStyle>;
  compact?: boolean;
}) {
  const p = usePalette();
  return (
    <View
      accessibilityRole="tablist"
      style={[{ flexDirection: "row", padding: 3, gap: 3, borderRadius: radius.pill, backgroundColor: p.segmentedTrack }, style]}
    >
      {segments.map((s) => {
        const on = s.value === value;
        return (
          <Pressable
            key={s.value}
            accessibilityRole="tab"
            accessibilityState={{ selected: on }}
            accessibilityLabel={s.a11y ?? s.label}
            onPress={() => onChange(s.value)}
            hitSlop={{ top: 3, bottom: 3 }}
            style={({ pressed }) => ({
              flex: 1,
              minWidth: 0,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 5,
              minHeight: compact ? 34 : 38,
              paddingHorizontal: space.sm,
              borderRadius: radius.pill,
              backgroundColor: on ? p.surface : pressed ? (p.dark ? p.surface2 : p.divider) : "transparent",
              ...(on && !p.dark ? { shadowColor: p.shadow, shadowOpacity: 0.14, shadowRadius: 6, shadowOffset: { width: 0, height: 2 }, elevation: 2 } : {}),
            })}
          >
            {s.icon ? <MaterialCommunityIcons name={s.icon} size={16} color={on ? p.accentText : p.muted} /> : null}
            <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: on ? p.accentText : p.muted, fontFamily: fonts.bodyBold, fontSize: compact ? 13 : 13.5 }}>
              {s.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const SHEET_ENTER_MS = 230;
const SHEET_EXIT_MS = 180;
const SHEET_SPRING_DAMPING = 24;
const SHEET_SPRING_STIFFNESS = 280;

/**
 * Bottom sheet with real finger-following swipe-down-to-dismiss:
 * dragging the top grab handle/header (or pulling down while the ScrollView is at y<=2)
 * tracks the finger via `Animated.Value` (`useNativeDriver: true`), fades the scrim,
 * and smoothly dismisses on >=96px travel or >=0.65 release velocity.
 */
export function PocketSheet({
  visible,
  onDismiss,
  title,
  sub,
  lead,
  headerRight,
  footer,
  children,
  scroll = true,
  maxHeight = "88%",
}: {
  visible: boolean;
  onDismiss: () => void;
  title: string;
  sub?: string;
  lead?: ReactNode;
  headerRight?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
  scroll?: boolean;
  maxHeight?: `${number}%`;
}) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const { keyboardOpen } = useKeyboardState();
  const padLeft = horizontalPad(space.lg, insets.left);
  const padRight = horizontalPad(space.lg, insets.right);
  const closedBottom = keyboardOpen ? 0 : insets.bottom;

  const dismissTravel = Math.max(windowHeight * 0.72, SHEET_SWIPE_DEFAULT_HEIGHT_PX);
  const dismissTravelRef = useRef(dismissTravel);
  const translateY = useRef(new Animated.Value(dismissTravel)).current;
  const scrimOpacity = useRef(new Animated.Value(0)).current;
  const sheetHeightRef = useRef(SHEET_SWIPE_DEFAULT_HEIGHT_PX);
  const { modalVisible, onNativeDismiss } = useSerializedModalVisible(visible);
  const scrollOffsetYRef = useRef(0);
  const closingRef = useRef(false);
  const dismissGuardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onDismissRef = useRef(onDismiss);
  useLayoutEffect(() => {
    onDismissRef.current = onDismiss;
    dismissTravelRef.current = dismissTravel;
  }, [dismissTravel, onDismiss]);

  const animateOpen = useCallback(() => {
    clearTimeout(dismissGuardTimerRef.current ?? undefined);
    dismissGuardTimerRef.current = null;
    closingRef.current = false;
    scrollOffsetYRef.current = 0;
    translateY.stopAnimation();
    scrimOpacity.stopAnimation();
    translateY.setValue(Math.max(sheetHeightRef.current, dismissTravelRef.current));
    scrimOpacity.setValue(0);
    Animated.parallel([
      Animated.timing(translateY, {
        toValue: 0,
        duration: SHEET_ENTER_MS,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }),
      Animated.timing(scrimOpacity, {
        toValue: 1,
        duration: SHEET_ENTER_MS,
        easing: Easing.out(Easing.quad),
        useNativeDriver: true,
      }),
    ]).start();
  }, [scrimOpacity, translateY]);

  useEffect(() => {
    if (modalVisible) {
      animateOpen();
      return () => {
        clearTimeout(dismissGuardTimerRef.current ?? undefined);
        dismissGuardTimerRef.current = null;
        closingRef.current = false;
      };
    }
    clearTimeout(dismissGuardTimerRef.current ?? undefined);
    dismissGuardTimerRef.current = null;
    closingRef.current = false;
  }, [modalVisible, animateOpen]);

  const dismissSmoothly = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(dismissGuardTimerRef.current ?? undefined);
      dismissGuardTimerRef.current = null;
      closingRef.current = false;
      onDismissRef.current();
    };
    // Hard safety guard: if an iOS/Fabric animation callback is dropped or preempted,
    // never leave an invisible fullscreen scrim trapping touches forever.
    dismissGuardTimerRef.current = setTimeout(finish, SHEET_EXIT_MS + SHEET_DISMISS_FALLBACK_EXTRA_MS);
    const exitTo = Math.max(sheetHeightRef.current + 36, dismissTravelRef.current);
    translateY.stopAnimation();
    scrimOpacity.stopAnimation();
    Animated.parallel([
      Animated.timing(translateY, {
        toValue: exitTo,
        duration: SHEET_EXIT_MS,
        easing: Easing.in(Easing.cubic),
        useNativeDriver: true,
      }),
      Animated.timing(scrimOpacity, {
        toValue: 0,
        duration: SHEET_EXIT_MS,
        useNativeDriver: true,
      }),
    ]).start(finish);
  }, [scrimOpacity, translateY]);

  const springBack = useCallback(() => {
    Animated.parallel([
      Animated.spring(translateY, {
        toValue: 0,
        damping: SHEET_SPRING_DAMPING,
        stiffness: SHEET_SPRING_STIFFNESS,
        mass: 0.9,
        useNativeDriver: true,
      }),
      Animated.timing(scrimOpacity, {
        toValue: 1,
        duration: 160,
        useNativeDriver: true,
      }),
    ]).start();
  }, [scrimOpacity, translateY]);

  const makePanResponder = useCallback(
    (fromHandle: boolean, claimStartOnBubble: boolean) =>
      PanResponder.create({
        // Android Fabric drops ACTION_MOVE/ACTION_UP inside <Modal> when no view claims ACTION_DOWN.
        // Bubble-phase start claim lets child Pressable buttons handle taps first while grab-handle
        // and header drags claim ACTION_DOWN immediately and follow the finger smoothly.
        onStartShouldSetPanResponder: () => claimStartOnBubble && !closingRef.current,
        onStartShouldSetPanResponderCapture: () => false,
        onMoveShouldSetPanResponder: (_evt, gesture) =>
          !closingRef.current &&
          canStartSheetSwipeDown({
            dy: gesture.dy,
            dx: gesture.dx,
            scrollOffsetY: fromHandle ? 0 : scrollOffsetYRef.current,
            fromHandle,
          }),
        onMoveShouldSetPanResponderCapture: (_evt, gesture) =>
          !closingRef.current &&
          canStartSheetSwipeDown({
            dy: gesture.dy,
            dx: gesture.dx,
            scrollOffsetY: fromHandle ? 0 : scrollOffsetYRef.current,
            fromHandle,
          }),
        onPanResponderTerminationRequest: () => false,
        onShouldBlockNativeResponder: () => true,
        onPanResponderGrant: () => {
          translateY.stopAnimation();
          scrimOpacity.stopAnimation();
        },
        onPanResponderMove: (_evt, gesture) => {
          const offset = clampSheetDragOffset(gesture.dy, Math.max(sheetHeightRef.current, dismissTravelRef.current));
          translateY.setValue(offset);
          const ratio = Math.min(1, offset / Math.max(sheetHeightRef.current, SHEET_SWIPE_DEFAULT_HEIGHT_PX));
          scrimOpacity.setValue(Math.max(0.12, 1 - ratio * 0.88));
        },
        onPanResponderRelease: (_evt, gesture) => {
          if (shouldDismissSheetSwipe({ dy: gesture.dy, vy: gesture.vy })) {
            dismissSmoothly();
          } else {
            springBack();
          }
        },
        onPanResponderTerminate: () => {
          closingRef.current = false;
          springBack();
        },
      }),
    [dismissSmoothly, scrimOpacity, springBack, translateY],
  );

  const handlePan = useMemo(() => makePanResponder(true, true), [makePanResponder]);
  const bodyPan = useMemo(() => makePanResponder(false, !scroll), [makePanResponder, scroll]);

  const handleScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    scrollOffsetYRef.current = Math.max(0, e.nativeEvent.contentOffset.y);
  }, []);

  if (!modalVisible) return null;

  return (
    <Modal visible transparent animationType="none" onDismiss={onNativeDismiss} onRequestClose={dismissSmoothly} statusBarTranslucent navigationBarTranslucent>
      <PocketKeyboardAvoidingView insideModal style={{ flex: 1, justifyContent: "flex-end" }}>
        <Animated.View
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            backgroundColor: p.scrim,
            opacity: scrimOpacity,
          }}
        >
          <Pressable accessibilityLabel="关闭" onPress={dismissSmoothly} style={{ flex: 1 }} />
        </Animated.View>
        <Animated.View
          collapsable={false}
          accessibilityViewIsModal
          onLayout={(e) => {
            const h = e.nativeEvent.layout.height;
            if (h > 0) sheetHeightRef.current = h;
          }}
          style={{
            maxHeight,
            backgroundColor: p.page,
            borderTopLeftRadius: radius.xl,
            borderTopRightRadius: radius.xl,
            overflow: "hidden",
            transform: [{ translateY }],
          }}
        >
          <View collapsable={false} style={{ backgroundColor: "transparent" }} {...handlePan.panHandlers}>
            <View
              collapsable={false}
              accessibilityRole="adjustable"
              accessibilityLabel="向下滑动关闭面板"
              style={{ alignItems: "center", justifyContent: "center", minHeight: 28, paddingTop: space.sm + 4, paddingBottom: space.xs + 2 }}
            >
              <View style={{ width: 42, height: 5, borderRadius: 3, backgroundColor: p.sheetHandle }} />
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, paddingLeft: padLeft, paddingRight: horizontalPad(space.md, insets.right), paddingTop: space.xs, paddingBottom: space.xs }}>
              {lead}
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text accessibilityRole="header" numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 19, lineHeight: 26, color: p.ink }}>
                  {title}
                </Text>
                {sub ? (
                  <Text numberOfLines={2} style={{ color: p.muted, fontSize: 13, lineHeight: 18 }}>
                    {sub}
                  </Text>
                ) : null}
              </View>
              {headerRight}
              <IconTile icon="close" tone="plain" size={40} onPress={dismissSmoothly} a11y="关闭" />
            </View>
          </View>
          {scroll ? (
            <View collapsable={false} style={{ flexShrink: 1 }} {...bodyPan.panHandlers}>
              <ScrollView
                onScroll={handleScroll}
                scrollEventThrottle={16}
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={{ paddingTop: space.lg, paddingLeft: padLeft, paddingRight: padRight, gap: space.lg, paddingBottom: footer ? space.lg : closedBottom + space.lg }}
              >
                {children}
              </ScrollView>
            </View>
          ) : (
            <View collapsable={false} style={{ flexShrink: 1, paddingBottom: footer ? 0 : closedBottom }} {...bodyPan.panHandlers}>
              {children}
            </View>
          )}
          {footer ? (
            <View style={{ paddingLeft: padLeft, paddingRight: padRight, paddingTop: space.sm, paddingBottom: closedBottom + space.md, gap: space.xs, borderTopWidth: 1, borderTopColor: p.divider }}>{footer}</View>
          ) : null}
        </Animated.View>
      </PocketKeyboardAvoidingView>
    </Modal>
  );
}

export interface DialogAction {
  label: string;
  onPress: () => void;
  /** `primary` (default for the last one), `danger`, or `ghost` (default for the others). */
  tone?: "primary" | "danger" | "ghost";
  disabled?: boolean;
  loading?: boolean;
}

/** Centered question card: a cute title, one paragraph (or children), and its buttons. */
export function PocketDialog({
  visible,
  onDismiss,
  title,
  body,
  children,
  actions,
  scroll,
  hero,
}: {
  visible: boolean;
  onDismiss: () => void;
  title: string;
  body?: string;
  children?: ReactNode;
  actions: DialogAction[];
  /** The body may be long (a list): it scrolls inside the card. */
  scroll?: boolean;
  /** A picture over a centred title (the mascot, for good news). */
  hero?: ReactNode;
}) {
  const p = usePalette();
  const { modalVisible, onNativeDismiss } = useSerializedModalVisible(visible);
  // Two short buttons sit side by side; longer labels or more buttons stack, main action on top.
  const stacked = actions.length > 2 || actions.some((a) => a.label.length > 6);
  const ordered = stacked ? [...actions].reverse() : actions;
  if (!modalVisible) return null;
  return (
    <Modal visible transparent animationType="fade" onDismiss={onNativeDismiss} onRequestClose={onDismiss} statusBarTranslucent navigationBarTranslucent>
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.xl }}>
        <Pressable accessibilityLabel="关闭" onPress={onDismiss} style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: p.scrim }} />
        <View
          accessibilityViewIsModal
          style={{
            width: "100%",
            maxWidth: 400,
            maxHeight: "84%",
            backgroundColor: p.surface,
            borderRadius: radius.xl,
            paddingTop: space.xl,
            paddingBottom: space.lg,
            gap: space.md,
            shadowColor: "#000",
            shadowOpacity: 0.2,
            shadowRadius: 20,
            elevation: 12,
          }}
        >
          {hero ? <View style={{ alignItems: "center" }}>{hero}</View> : null}
          <Text accessibilityRole="header" style={{ fontFamily: fonts.bodyBold, fontSize: 19, lineHeight: 26, color: p.ink, paddingHorizontal: space.xl, textAlign: hero ? "center" : "left" }}>
            {title}
          </Text>
          {scroll ? (
            <ScrollView style={{ flexGrow: 0, flexShrink: 1 }} contentContainerStyle={{ paddingHorizontal: space.lg }}>
              {body ? <Text style={{ color: p.muted, lineHeight: 22, paddingHorizontal: space.sm }}>{body}</Text> : null}
              {children}
            </ScrollView>
          ) : (
            <View style={{ paddingHorizontal: space.xl, gap: space.md }}>
              {body ? <Text style={{ color: p.muted, fontSize: 14.5, lineHeight: 22, textAlign: hero ? "center" : "left" }}>{body}</Text> : null}
              {children}
            </View>
          )}
          <View style={{ flexDirection: stacked ? "column" : "row", gap: space.sm, paddingHorizontal: space.lg, paddingTop: space.xs }}>
            {ordered.map((a, i) => {
              const isMain = stacked ? i === 0 : i === ordered.length - 1;
              const tone = a.tone ?? (isMain ? "primary" : "ghost");
              return (
                <PocketButton
                  key={a.label}
                  grow={!stacked}
                  variant={tone === "ghost" ? "ghost" : "primary"}
                  danger={tone === "danger"}
                  disabled={a.disabled}
                  loading={a.loading}
                  onPress={a.onPress}
                  block={stacked}
                >
                  {a.label}
                </PocketButton>
              );
            })}
          </View>
        </View>
      </View>
    </Modal>
  );
}

export interface SheetAction {
  key: string;
  label: string;
  sub?: string;
  icon: PocketIcon;
  onPress: () => void;
  danger?: boolean;
  disabled?: boolean;
}

/** A short list of things to do with one item (long-press menus, "more" buttons). */
export function PocketActionSheet({
  visible,
  onDismiss,
  title,
  sub,
  lead,
  actions,
}: {
  visible: boolean;
  onDismiss: () => void;
  title: string;
  sub?: string;
  lead?: ReactNode;
  actions: SheetAction[];
}) {
  const p = usePalette();
  return (
    <PocketSheet visible={visible} onDismiss={onDismiss} title={title} sub={sub} lead={lead} scroll={false}>
      <View style={{ paddingHorizontal: space.md, paddingTop: space.sm, paddingBottom: space.md }}>
        <View style={{ backgroundColor: p.surface, borderRadius: radius.card, paddingVertical: space.xs, overflow: "hidden" }}>
          {actions.map((a, i) => (
            <View key={a.key}>
              {i ? <View style={{ height: 1, backgroundColor: p.divider, marginLeft: space.lg + 36 + space.md }} /> : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={a.sub ? `${a.label}，${a.sub}` : a.label}
                accessibilityState={{ disabled: !!a.disabled }}
                disabled={a.disabled}
                onPress={() => {
                  onDismiss();
                  // iOS cannot present a new modal (a dialog, another sheet) while this one is still sliding away.
                  if (Platform.OS === "ios") setTimeout(a.onPress, 350);
                  else a.onPress();
                }}
                android_ripple={{ color: p.surface3 }}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.md,
                  minHeight: 54,
                  paddingHorizontal: space.lg,
                  opacity: a.disabled ? 0.45 : 1,
                  backgroundColor: pressed && Platform.OS === "ios" ? p.surface3 : "transparent",
                })}
              >
                <View style={{ width: 36, height: 36, borderRadius: radius.sm, alignItems: "center", justifyContent: "center", backgroundColor: a.danger ? p.errorContainer : p.accentContainer }}>
                  <MaterialCommunityIcons name={a.icon} size={19} color={a.danger ? p.error : p.accentText} />
                </View>
                <View style={{ flex: 1, gap: 1 }}>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: a.danger ? p.error : p.ink }}>{a.label}</Text>
                  {a.sub ? (
                    <Text numberOfLines={1} style={{ color: p.muted, fontSize: 12.5 }}>
                      {a.sub}
                    </Text>
                  ) : null}
                </View>
              </Pressable>
            </View>
          ))}
        </View>
      </View>
    </PocketSheet>
  );
}

/** The app's text box with a leading icon and an optional trailing action (paste, clear...). */
export function PocketInput({ icon, trailing, mono, style, ...rest }: TextInputProps & { icon?: PocketIcon; trailing?: ReactNode; mono?: boolean }) {
  const p = usePalette();
  const [focused, setFocused] = useState(false);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        minHeight: 50,
        paddingLeft: icon ? space.md : 0,
        paddingRight: trailing ? 4 : 0,
        borderRadius: radius.md,
        backgroundColor: p.surface2,
        borderWidth: focused ? 1.5 : 1,
        borderColor: focused ? p.primary : p.divider,
      }}
    >
      {icon ? <MaterialCommunityIcons name={icon} size={20} color={focused ? p.accentText : p.muted} /> : null}
      <TextInput
        placeholderTextColor={p.faint}
        autoCorrect={false}
        {...rest}
        onFocus={(e) => {
          setFocused(true);
          rest.onFocus?.(e);
        }}
        onBlur={(e) => {
          setFocused(false);
          rest.onBlur?.(e);
        }}
        style={[{ flex: 1, minHeight: 48, paddingHorizontal: icon ? 0 : space.md, color: p.ink, fontFamily: mono ? fonts.mono : fonts.body, fontSize: mono ? 14.5 : 15.5 }, style]}
      />
      {trailing}
    </View>
  );
}

/** Rounded search box with a clear button. */
export function PocketSearch({ value, onChangeText, placeholder, autoFocus, style, ...rest }: Omit<TextInputProps, "style"> & { style?: StyleProp<ViewStyle> }) {
  const p = usePalette();
  const [focused, setFocused] = useState(false);
  return (
    <View
      style={[
        {
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          minHeight: 46,
          paddingLeft: space.md,
          paddingRight: 4,
          borderRadius: radius.pill,
          backgroundColor: p.surface,
          borderWidth: focused ? 1.5 : 1,
          borderColor: focused ? p.primary : p.divider,
        },
        style,
      ]}
    >
      <CuteIcon name="search" size={18} color={p.muted} />
      <TextInput
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={p.faint}
        autoFocus={autoFocus}
        autoCorrect={false}
        autoCapitalize="none"
        returnKeyType="search"
        accessibilityLabel={placeholder}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        style={{ flex: 1, minHeight: 44, color: p.ink, fontFamily: fonts.body, fontSize: 15, paddingVertical: 0 }}
        {...rest}
      />
      {value ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="清空"
          onPress={() => onChangeText?.("")}
          style={({ pressed }) => ({ width: 38, height: 38, borderRadius: 19, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : "transparent" })}
        >
          <CuteIcon name="close" size={15} color={p.muted} strokeWidth={2.6} />
        </Pressable>
      ) : null}
    </View>
  );
}

/** A slim rounded progress bar (0..1). */
export function PocketProgress({ progress, color, height = 6, style }: { progress: number; color?: string; height?: number; style?: StyleProp<ViewStyle> }) {
  const p = usePalette();
  const v = Math.max(0, Math.min(1, progress));
  return (
    <View
      accessibilityRole="progressbar"
      accessibilityValue={{ min: 0, max: 100, now: Math.round(v * 100) }}
      style={[{ height, borderRadius: height / 2, backgroundColor: p.surface3, overflow: "hidden" }, style]}
    >
      <View style={{ width: `${v * 100}%`, height, borderRadius: height / 2, backgroundColor: color ?? p.primary }} />
    </View>
  );
}

/** Rounded check box (for lists that turn items on and off). */
export function PocketCheck({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  const p = usePalette();
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={label}
      accessibilityState={{ checked, disabled: !!disabled }}
      disabled={disabled}
      onPress={() => onChange(!checked)}
      hitSlop={10}
      style={{ width: 24, height: 24, borderRadius: 8, alignItems: "center", justifyContent: "center", borderWidth: checked ? 0 : 2, borderColor: p.faint, backgroundColor: checked ? p.primary : "transparent", opacity: disabled ? 0.5 : 1 }}
    >
      {checked ? <CuteIcon name="check" size={15} color={p.onPrimary} strokeWidth={2.8} /> : null}
    </Pressable>
  );
}

/** Small round icon action for list rows (reorder, remove...): 44 pt target around a 36 pt tile. */
export function RowAction({ icon, onPress, a11y, disabled, danger }: { icon: PocketIcon; onPress: () => void; a11y: string; disabled?: boolean; danger?: boolean }) {
  const p = usePalette();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={a11y}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={4}
      style={({ pressed }) => ({
        width: 40,
        height: 40,
        borderRadius: 20,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: pressed ? (danger ? p.errorPressed : p.accentPressed) : danger ? p.errorContainer : p.surface2,
        borderWidth: 1,
        borderColor: danger ? p.errorBorder : p.divider,
        opacity: disabled ? 0.35 : 1,
      })}
    >
      <MaterialCommunityIcons name={icon} size={20} color={danger ? p.error : p.ink} />
    </Pressable>
  );
}
