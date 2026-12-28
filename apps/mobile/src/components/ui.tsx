import { useEffect, useId, useMemo, useRef, type ReactNode } from "react";
import { Image, Pressable, StyleSheet, useWindowDimensions, View, type StyleProp, type ViewStyle } from "react-native";
import { LinearGradient } from "expo-linear-gradient";
import type { NativeStackHeaderProps } from "expo-router/native-stack";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Circle, Defs, Ellipse, G, LinearGradient as SvgLinearGradient, Path, Stop, SvgXml } from "react-native-svg";
import Animated, { cancelAnimation, Easing, FadeInDown, FadeOut, useAnimatedStyle, useSharedValue, withRepeat, withSequence, withTiming, type SharedValue } from "react-native-reanimated";
import { resolveBuiltinAgentIconSpec, type AgentStatus, type ModelBrandIconSpec } from "@herdr-pocket/protocol";
import { usePalette } from "../theme/theme";
import { fonts, motion, radius, space, statusColors, statusLabel } from "../theme/tokens";
import { harnessLook } from "../lib/harness";
import { useRemoteIcon } from "../lib/harnessRemote";
import { goBackFromStackHeader } from "../lib/mobileNavGuard";
import { useSettings } from "../lib/store";
import { Mascot, type MascotMood } from "./Mascot";
import { CuteIcon, type CuteIconName } from "./icons";
import { StatusIndicatorGlyph } from "./StatusIndicatorGlyph";

/** Soft pink → lavender page background. */
export function PageBackground({ children, style }: { children?: ReactNode; style?: StyleProp<ViewStyle> }) {
  const p = usePalette();
  return (
    <LinearGradient colors={[p.pageTop, p.pageBottom]} style={[{ flex: 1 }, style]}>
      {children}
    </LinearGradient>
  );
}

export type TileTone = "primary" | "soft" | "plain" | "danger";

/**
 * Round icon button in the app's own style: a pastel tile, a chubby duotone
 * icon, and a small squash when pressed. `primary` is the pink action
 * (send, call), `soft` a tinted helper, `plain` a quiet header action.
 */
export function IconTile({
  icon,
  onPress,
  onLongPress,
  a11y,
  tone = "soft",
  size = 44,
  iconSize,
  disabled,
  active,
  shape = "round",
}: {
  icon: CuteIconName;
  onPress?: () => void;
  onLongPress?: () => void;
  a11y: string;
  tone?: TileTone;
  size?: number;
  iconSize?: number;
  disabled?: boolean;
  /** A toggle that is on. */
  active?: boolean;
  shape?: "round" | "squircle";
}) {
  const p = usePalette();
  const look = tileLook(p, active ? "primary" : tone, disabled);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={a11y}
      accessibilityState={{ disabled: !!disabled, selected: active }}
      disabled={disabled}
      onPress={onPress}
      onLongPress={onLongPress}
      hitSlop={4}
      style={({ pressed }) => ({
        width: size,
        height: size,
        flexShrink: 0,
        borderRadius: shape === "round" ? size / 2 : Math.round(size * 0.36),
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: pressed ? look.pressed : look.bg,
        borderWidth: look.border ? 1 : 0,
        borderColor: look.border,
        transform: [{ scale: pressed ? 0.92 : 1 }],
      })}
    >
      <CuteIcon name={icon} size={iconSize ?? Math.round(size * 0.52)} color={look.ink} fill={look.fill} />
    </Pressable>
  );
}

function tileLook(p: ReturnType<typeof usePalette>, tone: TileTone, disabled?: boolean): { bg: string; pressed: string; ink: string; fill: string; border?: string } {
  if (disabled) return { bg: p.surface2, pressed: p.surface3, ink: p.faint, fill: "none" };
  switch (tone) {
    case "primary":
      return { bg: p.primary, pressed: p.primaryPressed, ink: p.onPrimary, fill: p.onPrimary };
    case "danger":
      return { bg: p.dark ? "#DC2626" : p.error, pressed: p.dark ? "#EF4444" : p.errorPressed, ink: "#FFFFFF", fill: "#FFFFFF" };
    case "plain":
      return { bg: p.dark ? p.surface : p.surface, pressed: p.accentContainer, ink: p.ink, fill: p.accentContainer, border: p.divider };
    default:
      return { bg: p.accentContainer, pressed: p.accentPressed, ink: p.accentText, fill: p.surface };
  }
}

/** The pink send button: a short pill with a paper plane. */
export function SendPill({
  onPress,
  disabled,
  a11y = "发送",
  width = 54,
  height = 42,
}: {
  onPress: () => void;
  disabled?: boolean;
  a11y?: string;
  width?: number;
  height?: number;
}) {
  const p = usePalette();
  const iconSize = Math.round(height * 0.48);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={a11y}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={4}
      style={({ pressed }) => ({
        width,
        height,
        flexShrink: 0,
        borderRadius: Math.round(height / 2),
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: disabled ? p.surface2 : pressed ? p.primaryPressed : p.primary,
        transform: [{ scale: pressed ? 0.94 : 1 }],
      })}
    >
      <CuteIcon name="plane" size={iconSize} color={disabled ? p.faint : p.onPrimary} fill={disabled ? "none" : p.onPrimary} strokeWidth={2} />
    </Pressable>
  );
}

/** Soft card: radius 20, faint pink-tinted shadow, no heavy border. */
export function Card({
  children,
  style,
  outerStyle,
  onPress,
  onLongPress,
  accessibilityLabel,
  flat,
}: {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  /** Layout style for the pressable wrapper (e.g. flex: 1 inside a row). */
  outerStyle?: StyleProp<ViewStyle>;
  onPress?: () => void;
  onLongPress?: () => void;
  accessibilityLabel?: string;
  /** No shadow (for nested tiles). */
  flat?: boolean;
}) {
  const p = usePalette();
  const scale = useSharedValue(1);
  const anim = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
  const base: ViewStyle = {
    backgroundColor: p.surface,
    borderRadius: radius.card,
    ...(!p.dark ? { borderWidth: 1, borderColor: p.divider } : {}),
    ...(flat
      ? {}
      : {
          shadowColor: p.shadow,
          shadowOpacity: p.dark ? 0.3 : 0.08,
          shadowRadius: 14,
          shadowOffset: { width: 0, height: 4 },
          elevation: p.dark ? 0 : 2,
        }),
  };
  if (!onPress && !onLongPress) return <View style={[base, style]}>{children}</View>;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={onPress}
      onLongPress={onLongPress}
      style={outerStyle}
      onPressIn={() => scale.set(withTiming(0.98, { duration: motion.press }))}
      onPressOut={() => scale.set(withTiming(1, { duration: motion.quick, easing: motion.glide }))}
    >
      <Animated.View style={[base, style, anim]}>{children}</Animated.View>
    </Pressable>
  );
}

/*
 * The looping animations below restart from their rest value each time: a hidden tab pauses them
 * (effects clean up), and a repeat restarts every cycle from wherever it began, so resuming
 * mid-cycle would jump or narrow the motion.
 */

/** Dot that gently "breathes" while an agent is active. */
export function BreathingDot({ color, active, size = 7 }: { color: string; active: boolean; size?: number }) {
  const v = useSharedValue(1);
  useEffect(() => {
    v.set(1);
    if (active) v.set(withRepeat(withSequence(withTiming(0.35, { duration: motion.breathe / 2 }), withTiming(1, { duration: motion.breathe / 2 })), -1));
    return () => cancelAnimation(v);
  }, [active, v]);
  const core = useAnimatedStyle(() => ({ opacity: 0.45 + v.value * 0.55 }));
  return <Animated.View style={[{ width: size, height: size, borderRadius: size, backgroundColor: color }, core]} />;
}

/** Three dots taking turns, like someone typing: the lit one brightens and hops a little. */
export function TypingDots({ color, size = 6 }: { color: string; size?: number }) {
  const t = useSharedValue(0);
  useEffect(() => {
    t.set(0);
    t.set(withRepeat(withTiming(3, { duration: 1260, easing: Easing.linear }), -1, false));
    return () => cancelAnimation(t);
  }, [t]);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: Math.round(size * 0.7), height: size * 2 }}>
      {[0, 1, 2].map((i) => (
        <TypingDot key={i} t={t} i={i} size={size} color={color} />
      ))}
    </View>
  );
}

function TypingDot({ t, i, size, color }: { t: SharedValue<number>; i: number; size: number; color: string }) {
  const anim = useAnimatedStyle(() => {
    const phase = (t.value - i + 3) % 3;
    const lit = phase < 1 ? Math.sin(phase * Math.PI) : 0;
    return { opacity: 0.3 + lit * 0.7, transform: [{ translateY: -lit * size * 0.4 }] };
  });
  return <Animated.View style={[{ width: size, height: size, borderRadius: size / 2, backgroundColor: color }, anim]} />;
}

const STATUS_ICON: Record<AgentStatus, CuteIconName> = { working: "working", blocked: "blocked", done: "done", idle: "idle", unknown: "idle" };

/** High-contrast semantic accents matching Desktop `--v3-working` / crisp done checkmark (zero per-row loops). */
const STATUS_WORKING_LIGHT = "#2563EB";
const STATUS_WORKING_DARK = "#60A5FA";
const STATUS_WORKING_BG_LIGHT = "rgba(37, 99, 235, 0.10)";
const STATUS_WORKING_BG_DARK = "rgba(96, 165, 250, 0.16)";
const STATUS_WORKING_BORDER_LIGHT = "rgba(37, 99, 235, 0.24)";
const STATUS_WORKING_BORDER_DARK = "rgba(96, 165, 250, 0.30)";
const STATUS_DONE_CIRCLE_LIGHT = "#16A34A";
const STATUS_DONE_CIRCLE_DARK = "#34D399";
const STATUS_DONE_BG_LIGHT = "rgba(22, 163, 74, 0.10)";
const STATUS_DONE_BG_DARK = "rgba(52, 211, 153, 0.14)";

/** Status chip: unmistakable cobalt `运行中` & emerald checkmark `已完成` without per-row infinite animation loops. */
export function StatusPill({
  status,
  compact,
  label = statusLabel[status],
  alma,
  errored,
}: {
  status: AgentStatus;
  compact?: boolean;
  label?: string;
  alma?: boolean;
  errored?: boolean;
}) {
  const p = usePalette();
  const c = statusColors(status, p);
  const workingAccent = p.dark ? STATUS_WORKING_DARK : STATUS_WORKING_LIGHT;
  const workingBg = p.dark ? STATUS_WORKING_BG_DARK : STATUS_WORKING_BG_LIGHT;
  const workingBorder = p.dark ? STATUS_WORKING_BORDER_DARK : STATUS_WORKING_BORDER_LIGHT;
  const doneCircle = p.dark ? STATUS_DONE_CIRCLE_DARK : STATUS_DONE_CIRCLE_LIGHT;
  const doneBg = p.dark ? STATUS_DONE_BG_DARK : STATUS_DONE_BG_LIGHT;

  if (alma) {
    if (!errored && status === "working") {
      return (
        <View
          accessibilityLabel={label}
          style={{
            flexDirection: "row",
            alignItems: "center",
            flexShrink: 0,
            gap: 5,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingHorizontal: compact ? 7 : 8,
              paddingVertical: compact ? 2 : 3,
              borderRadius: radius.pill,
              backgroundColor: workingBg,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: workingBorder,
            }}
          >
            <StatusIndicatorGlyph state="working" size={14} />
            <Text numberOfLines={1} style={{ color: workingAccent, fontFamily: fonts.bodyBold, fontSize: compact ? 11.5 : 12.5 }}>
              {label}
            </Text>
          </View>
          <MaterialCommunityIcons name="chevron-right" size={16} color={p.faint} />
        </View>
      );
    }

    if (!errored && status === "done") {
      return (
        <View
          accessibilityLabel={label}
          style={{
            flexDirection: "row",
            alignItems: "center",
            flexShrink: 0,
            gap: 5,
          }}
        >
          <StatusIndicatorGlyph state="done" size={16} />
          <Text numberOfLines={1} style={{ color: doneCircle, fontFamily: fonts.bodySemi, fontSize: compact ? 11.5 : 12.5 }}>
            {label}
          </Text>
          <MaterialCommunityIcons name="chevron-right" size={16} color={p.faint} />
        </View>
      );
    }

    const glyphState = errored ? "error" : status === "blocked" ? "blocked" : "idle";
    const textColor = errored
      ? p.error
      : status === "blocked"
        ? p.almaBlockedText
        : p.muted;
    const showText = Boolean(errored || status === "blocked" || label === "子任务中");
    return (
      <View
        accessibilityLabel={label}
        style={{
          flexDirection: "row",
          alignItems: "center",
          flexShrink: 0,
          gap: 5,
        }}
      >
        <StatusIndicatorGlyph state={glyphState} compact size={15} />
        {showText ? (
          <Text numberOfLines={1} style={{ color: textColor, fontFamily: fonts.bodySemi, fontSize: compact ? 12 : 13 }}>
            {label}
          </Text>
        ) : null}
        <MaterialCommunityIcons name="chevron-right" size={16} color={p.faint} />
      </View>
    );
  }

  const size = compact ? 13 : 15;
  const isWorking = !errored && status === "working";
  const isDone = !errored && status === "done";
  const pillBg = isWorking ? workingBg : isDone ? doneBg : c.bg;
  const pillFg = isWorking ? workingAccent : isDone ? doneCircle : c.fg;
  return (
    <View
      accessibilityLabel={label}
      style={{
        flexDirection: "row",
        alignItems: "center",
        flexShrink: 0,
        gap: 5,
        backgroundColor: pillBg,
        borderRadius: radius.pill,
        paddingLeft: compact ? 7 : 8,
        paddingRight: compact ? 9 : 11,
        paddingVertical: compact ? 3 : 4,
      }}
    >
      {isWorking ? (
        <StatusIndicatorGlyph state="working" size={size} />
      ) : isDone ? (
        <View
          style={{
            width: compact ? 14 : 16,
            height: compact ? 14 : 16,
            borderRadius: compact ? 7 : 8,
            backgroundColor: doneCircle,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <MaterialCommunityIcons name="check" size={compact ? 10 : 11} color="#FFFFFF" />
        </View>
      ) : (
        <CuteIcon name={STATUS_ICON[status]} size={size} color={pillFg} fill={p.dark ? "transparent" : "#FFFFFF"} strokeWidth={2.4} />
      )}
      <Text style={{ color: pillFg, fontFamily: fonts.bodyBold, fontSize: compact ? 12 : 13 }}>{label}</Text>
    </View>
  );
}

function renderMobileOfficialSpec(spec: ModelBrandIconSpec, uid: string, color: string, size: number) {
  const rootFill = spec.defaultFill === "currentColor" ? color : (spec.defaultFill ?? "none");
  return (
    <Svg
      width={size}
      height={size}
      viewBox={spec.viewBox}
      fill={rootFill}
      fillRule={spec.defaultFillRule as "evenodd" | "nonzero" | undefined}
    >
      {spec.gradients?.length ? (
        <Defs>
          {spec.gradients.map((g) => (
            <SvgLinearGradient
              key={g.localId}
              id={`${uid}-${g.localId}`}
              x1={g.x1}
              y1={g.y1}
              x2={g.x2}
              y2={g.y2}
              gradientUnits={g.gradientUnits as "userSpaceOnUse" | "objectBoundingBox" | undefined}
            >
              {g.stops.map((s, idx) => (
                <Stop key={idx} offset={s.offset} stopColor={s.color} stopOpacity={s.opacity} />
              ))}
            </SvgLinearGradient>
          ))}
        </Defs>
      ) : null}
      {spec.elements.map((el, idx) => {
        const rawFill = el.fill === "currentColor" ? color : el.fill;
        const fill = el.fillGradient ? `url(#${uid}-${el.fillGradient})` : rawFill;
        if (el.tag === "path") {
          return (
            <Path
              key={idx}
              d={el.d}
              fill={fill}
              fillRule={el.fillRule as "evenodd" | "nonzero" | undefined}
              clipRule={el.clipRule as "evenodd" | "nonzero" | undefined}
              fillOpacity={el.fillOpacity}
            />
          );
        }
        if (el.tag === "circle") {
          return <Circle key={idx} cx={el.cx} cy={el.cy} r={el.r} fill={fill} fillOpacity={el.fillOpacity} />;
        }
        return (
          <Ellipse
            key={idx}
            cx={el.cx}
            cy={el.cy}
            rx={el.rx}
            ry={el.ry}
            fill={fill}
            fillOpacity={el.fillOpacity}
          />
        );
      })}
    </Svg>
  );
}

/**
 * Unified theme-aware agent icon / avatar across all Mobile lists, sheets & headers.
 * Respects `useSettings.agentIconTheme` (`default`, `uniflo-mono`, `pocket-cute`, `soft-badge`, `terminal-mono`).
 */
export function HarnessAvatar({
  harness,
  isShell,
  size = 42,
  dim,
  themeId,
}: {
  harness: string;
  isShell: boolean;
  size?: number;
  dim?: boolean;
  themeId?: string;
}) {
  const uid = useId().replace(/:/g, "");
  const p = usePalette();
  const storedThemeId = useSettings((s) => s.agentIconTheme);
  const activeThemeId = themeId ?? storedThemeId;
  const look = harnessLook(harness, isShell);
  const remote = useRemoteIcon(look.remoteId);
  const spec = useMemo(
    () =>
      resolveBuiltinAgentIconSpec(activeThemeId, {
        harness,
        isShell,
        mode: p.dark ? "dark" : "light",
      }),
    [activeThemeId, harness, isShell, p.dark],
  );

  const isSticker = spec.renderMode === "sticker";
  const isTinted = spec.renderMode === "tinted-badge";
  const isOfficialSquircle =
    spec.renderMode === "official-color" && spec.container === "squircle" && Boolean(spec.bg);
  const isMonogram = spec.renderMode === "monogram";
  const isMono = spec.renderMode === "monochrome";
  const isCompactBorderless = size <= 14 && (spec.renderMode === "official-color" || isMono);
  const fg = isMono ? p.ink : spec.color === "currentColor" ? p.ink : spec.color;
  const mark = isCompactBorderless
    ? size
    : Math.max(10, Math.round(size * (isOfficialSquircle ? 0.68 : spec.renderMode === "official-color" ? 0.62 : 0.56)));
  const tileRadius = isSticker ? size / 2 : Math.max(5, Math.round(size * 0.28));
  const containerBg = isCompactBorderless
    ? "transparent"
    : isSticker
      ? (p.dark ? look.darkBg : look.bg)
      : isTinted || isOfficialSquircle
        ? (spec.bg ?? (p.dark ? look.darkBg : look.bg))
        : p.surface2;
  const showHairlineBorder = !isCompactBorderless && !isSticker && !isTinted;
  const tileBorderColor = isOfficialSquircle ? `${fg}33` : p.divider;
  const monogramSize =
    spec.monogram.length >= 3
      ? Math.max(8, Math.round(size * 0.32))
      : spec.monogram.length === 2
        ? Math.max(9, Math.round(size * 0.4))
        : Math.max(10, Math.round(size * 0.48));

  const sticker = look.image ? <Image source={look.image} style={{ width: size, height: size, borderRadius: size / 2 }} /> : null;
  const vectorGlyph = (
    <Svg width={mark} height={mark} viewBox="0 0 24 24">
      <G fill={fg}>
        {spec.glyphPaths.map((g, i) => (
          <Path key={i} d={g.d} fillRule={g.fillRule ?? "evenodd"} clipRule={g.clipRule} opacity={g.opacity} transform={g.transform} />
        ))}
      </G>
    </Svg>
  );

  return (
    <View
      accessibilityLabel={spec.label}
      style={{
        width: size,
        height: size,
        borderRadius: tileRadius,
        backgroundColor: containerBg,
        borderWidth: showHairlineBorder ? 1 : 0,
        borderColor: tileBorderColor,
        alignItems: "center",
        justifyContent: "center",
        opacity: dim ? 0.55 : 1,
        overflow: "hidden",
      }}
    >
      {isSticker ? (
        sticker && !look.generic ? (
          sticker
        ) : remote ? (
          <SvgXml xml={remote} width={mark} height={mark} color={p.ink} fallback={sticker ?? vectorGlyph} />
        ) : (
          sticker ?? vectorGlyph
        )
      ) : isMonogram ? (
        <Text
          style={{
            color: p.ink,
            fontFamily: fonts.monoBold,
            fontSize: monogramSize,
            lineHeight: Math.round(monogramSize * 1.2),
          }}
        >
          {spec.monogram}
        </Text>
      ) : spec.officialColorSpec ? (
        renderMobileOfficialSpec(spec.officialColorSpec, uid, fg, mark)
      ) : (
        vectorGlyph
      )}
    </View>
  );
}

export function EmptyState({ title, body, mood = "sleepy", action }: { title: string; body?: string; mood?: MascotMood; action?: ReactNode }) {
  const p = usePalette();
  return (
    <View style={{ alignItems: "center", paddingVertical: space.xxxl, paddingHorizontal: space.xxl, gap: space.md }}>
      <Mascot mood={mood} size={140} />
      <Text style={{ fontFamily: fonts.cute, fontSize: 20, color: p.ink, textAlign: "center" }}>{title}</Text>
      {body ? <Text style={{ color: p.muted, textAlign: "center", lineHeight: 21 }}>{body}</Text> : null}
      {action}
    </View>
  );
}

/** Full-screen "配对成功" moment with the cheering sticker; shown briefly before entering the app. */
export function PairSuccess({ sub }: { sub?: string }) {
  const p = usePalette();
  return (
    <View accessibilityLiveRegion="assertive" style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, alignItems: "center", justifyContent: "center", gap: space.md, backgroundColor: p.page }}>
      <Mascot mood="yay" size={180} />
      <Text style={{ fontFamily: fonts.cute, fontSize: 26, lineHeight: 34, color: p.ink }}>配对成功</Text>
      {sub ? <Text style={{ color: p.muted }}>{sub}</Text> : null}
    </View>
  );
}

export function SectionHeader({ title, right, dot, dim, compact }: { title: string; right?: ReactNode; dot?: string; dim?: boolean; compact?: boolean }) {
  const p = usePalette();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: space.xs, paddingTop: compact ? space.sm : space.xl, paddingBottom: compact ? space.xs : space.sm, gap: space.sm, opacity: dim ? 0.6 : 1 }}>
      {dot ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: dot }} /> : null}
      <Text style={{ flex: 1, fontFamily: fonts.bodyBold, color: p.muted, fontSize: 14 }} numberOfLines={1}>
        {title}
      </Text>
      {right}
    </View>
  );
}

/** Large cute page title (ZCOOL KuaiLe). */
export function PageTitle({ children, sub, right }: { children: ReactNode; sub?: string; right?: ReactNode }) {
  const p = usePalette();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
      <View style={{ flex: 1, gap: space.xs }}>
        <Text style={{ fontFamily: fonts.cute, fontSize: 30, lineHeight: 40, color: p.ink }}>{children}</Text>
        {sub ? <Text style={{ color: p.muted, fontSize: 14.5 }}>{sub}</Text> : null}
      </View>
      {right}
    </View>
  );
}

export type PocketToastTone = "hangup" | "info" | "error";

/** Compact pastel floating pill toast, replacing full-width dark Material Snackbars. */
export function PocketToast({
  visible,
  message,
  onDismiss,
  duration,
  bottom = 86,
  tone = "info",
  action,
}: {
  visible: boolean;
  message: string | null;
  onDismiss: () => void;
  duration?: number;
  bottom?: number;
  tone?: PocketToastTone;
  action?: { label: string; onPress: () => void };
}) {
  const p = usePalette();
  const dismissRef = useRef(onDismiss);
  useEffect(() => {
    dismissRef.current = onDismiss;
  }, [onDismiss]);
  const ms = duration ?? (tone === "hangup" ? 1100 : action ? 3800 : tone === "error" ? 2500 : 2000);

  useEffect(() => {
    if (!visible || !message) return;
    const t = setTimeout(() => dismissRef.current(), ms);
    return () => clearTimeout(t);
  }, [visible, message, ms]);

  if (!visible || !message) return null;

  const badgeBg = tone === "error" ? p.errorContainer : p.accentContainer;
  const badgeColor = tone === "error" ? p.error : p.accentText;
  const badgeIcon: CuteIconName = tone === "hangup" ? "hangup" : tone === "error" ? "alert" : "check";

  return (
    <View pointerEvents="box-none" style={{ position: "absolute", left: space.lg, right: space.lg, bottom, alignItems: "center", zIndex: 50 }}>
      <Animated.View entering={FadeInDown.duration(150)} exiting={FadeOut.duration(120)} style={{ maxWidth: 340 }}>
        <Pressable
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          onPress={onDismiss}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 9,
            paddingLeft: 9,
            paddingRight: action ? 9 : 15,
            paddingVertical: 7,
            borderRadius: radius.pill,
            backgroundColor: p.surface,
            borderWidth: 1,
            borderColor: tone === "error" ? p.errorBorder : p.divider,
            shadowColor: p.shadow,
            shadowOpacity: p.dark ? 0.34 : 0.16,
            shadowRadius: 14,
            shadowOffset: { width: 0, height: 5 },
            elevation: p.dark ? 0 : 4,
          }}
        >
          <View style={{ width: 24, height: 24, borderRadius: 12, flexShrink: 0, backgroundColor: badgeBg, alignItems: "center", justifyContent: "center" }}>
            <CuteIcon name={badgeIcon} size={14} color={badgeColor} fill={badgeBg} />
          </View>
          <Text numberOfLines={3} style={{ flexShrink: 1, minWidth: 0, color: p.ink, fontSize: 13.5, lineHeight: 19, fontFamily: fonts.bodySemi }}>
            {message}
          </Text>
          {action ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                action.onPress();
                onDismiss();
              }}
              style={({ pressed }) => ({
                flexShrink: 0,
                paddingHorizontal: 10,
                paddingVertical: 4,
                borderRadius: radius.pill,
                backgroundColor: pressed ? p.primaryPressed : p.accentContainer,
              })}
            >
              <Text style={{ color: p.accentText, fontSize: 12.5, fontFamily: fonts.bodyBold }}>{action.label}</Text>
            </Pressable>
          ) : null}
        </Pressable>
      </Animated.View>
    </View>
  );
}

/**
 * Custom native-stack header replacing native `UINavigationBar` items so iOS 26
 * Liquid Glass never wraps our pastel `IconTile` back button in a second pill.
 */
export function PocketStackHeader({ back, options, navigation }: NativeStackHeaderProps) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const canGoBack = back != null;
  const center = options.headerTitleAlign === "center" && canGoBack && !options.headerLeft && !options.headerRight;
  const backSize = center ? 44 : 40;
  const customLeft = options.headerLeft?.({
    canGoBack,
    tintColor: p.ink,
    backgroundColor: p.pageTop,
    label: back?.title,
    href: back?.href,
  });
  const leftNode =
    customLeft !== undefined ? (
      customLeft
    ) : canGoBack ? (
      <IconTile icon="back" tone="plain" size={backSize} onPress={() => goBackFromStackHeader(navigation)} a11y="返回" />
    ) : null;

  const titleText = typeof options.headerTitle === "string" ? options.headerTitle : (options.title ?? "");
  const titleNode =
    typeof options.headerTitle === "function" ? (
      <View style={{ flex: 1, minWidth: 0 }}>
        {options.headerTitle({ children: options.title ?? "", tintColor: p.ink })}
      </View>
    ) : (
      <Text
        numberOfLines={1}
        style={{
          flex: 1,
          minWidth: 0,
          fontFamily: fonts.bodyBold,
          fontSize: width < 360 ? 17 : 18, textAlign: center ? "center" : undefined,
          lineHeight: 24,
          color: p.ink,
        }}
      >
        {titleText}
      </Text>
    );

  const rightNode = options.headerRight?.({
    canGoBack,
    tintColor: p.ink,
    backgroundColor: p.pageTop,
  });

  return (
    <View
      style={{
        backgroundColor: p.pageTop,
        paddingTop: insets.top + 4,
        paddingBottom: 6,
        paddingHorizontal: Math.max(space.lg, Math.max(insets.left, insets.right) + space.sm),
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        minHeight: insets.top + 52,
      }}
    >
      {leftNode}
      {titleNode}
      {rightNode ? <View style={{ flexShrink: 0 }}>{rightNode}</View> : center ? <View style={{ width: backSize }} /> : null}
    </View>
  );
}
