/**
 * Native Atmamis Light/Dark chrome tokens and refined hairline React Native primitives
 * for the outer Mobile Assistant Hub, Two-Zone Party Rail, Hero Halo, and Inline Task Tags.
 *
 * Palette (strictly WCAG AA >= 4.5:1 text / >= 3.0:1 UI, zero emoji, zero pink, zero purple):
 * - Light: Crisp Porcelain `#F7F8FA` / White `#FFFFFF` / Hairline `#E2E8F0` / Slate Ink `#0F172A`
 * - Dark: Deep Obsidian `#141820` / Elevated `#171B24` / Hairline `#272E3D` / Soft White `#F1F5F9`
 * - Semantic Accents: Cobalt `#2563EB`/`#60A5FA`, Sky `#0284C7`/`#38BDF8`, Emerald `#047857`/`#34D399`,
 *   Amber `#B45309`/`#FBBF24`, Crimson `#B91C1C`/`#F87171`
 *
 * Minimal RN imports (`Pressable`, `StyleSheet`, `View`) ensure compatibility across all test harnesses.
 */
import type { ComponentProps, ReactNode } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { fonts } from "../../theme/tokens";

type MciIconName = ComponentProps<typeof MaterialCommunityIcons>["name"];

export interface RadioHudPalette {
  dark: boolean;
  surface: string;
  plate: string;
  platePressed: string;
  recessed: string;
  ink: string;
  mutedInk: string;
  telemetryInk: string;
  border: string;
  borderSoft: string;
  hardShadow: string;
  specularTop: string;
  stripeColor: string;
  acidLime: string;
  acidLimeInk: string;
  acidLimeSoft: string;
  acidLimeBorder: string;
  signalOrange: string;
  signalOrangeInk: string;
  signalOrangeSoft: string;
  signalOrangeBorder: string;
  signalCyan: string;
  signalCyanInk: string;
  signalCyanText: string;
  signalCyanSoft: string;
  signalCyanBorder: string;
  amber: string;
  amberInk: string;
  amberSoft: string;
  amberBorder: string;
  neutral: string;
  neutralSoft: string;
  neutralBorder: string;
  channelPips: { messages: string; partners: string; journal: string; dressup: string };
  channelSoftBgs: { messages: string; partners: string; journal: string; dressup: string };
}

const LIGHT_NATIVE_HUB_PALETTE: RadioHudPalette = {
  dark: false,
  surface: "#F7F8FA",
  plate: "#FFFFFF",
  platePressed: "#EEF2F6",
  recessed: "#F1F5F9",
  ink: "#0F172A",
  mutedInk: "#526075",
  telemetryInk: "#475569",
  border: "#E2E8F0",
  borderSoft: "#CBD5E1",
  hardShadow: "rgba(15, 23, 42, 0.06)",
  specularTop: "rgba(255, 255, 255, 0.90)",
  stripeColor: "rgba(15, 23, 42, 0.06)",
  acidLime: "#2563EB",
  acidLimeInk: "#FFFFFF",
  acidLimeSoft: "#EFF6FF",
  acidLimeBorder: "#BFDBFE",
  signalOrange: "#B91C1C",
  signalOrangeInk: "#FFFFFF",
  signalOrangeSoft: "#FEF2F2",
  signalOrangeBorder: "#FCA5A5",
  signalCyan: "#047857",
  signalCyanInk: "#FFFFFF",
  signalCyanText: "#0369A1",
  signalCyanSoft: "#ECFDF5",
  signalCyanBorder: "#A7F3D0",
  amber: "#B45309",
  amberInk: "#FFFFFF",
  amberSoft: "#FFFBEB",
  amberBorder: "#FDE68A",
  neutral: "#526075",
  neutralSoft: "#F1F5F9",
  neutralBorder: "#CBD5E1",
  channelPips: { messages: "#0284C7", partners: "#047857", journal: "#B45309", dressup: "#2563EB" },
  channelSoftBgs: { messages: "#E0F2FE", partners: "#ECFDF5", journal: "#FFFBEB", dressup: "#EFF6FF" },
};

const DARK_NATIVE_HUB_PALETTE: RadioHudPalette = {
  dark: true,
  surface: "#141820",
  plate: "#171B24",
  platePressed: "#222836",
  recessed: "#0F1117",
  ink: "#F1F5F9",
  mutedInk: "#94A3B8",
  telemetryInk: "#CBD5E1",
  border: "#272E3D",
  borderSoft: "#333C4F",
  hardShadow: "rgba(0, 0, 0, 0.28)",
  specularTop: "rgba(241, 245, 249, 0.08)",
  stripeColor: "rgba(241, 245, 249, 0.06)",
  acidLime: "#60A5FA",
  acidLimeInk: "#0F1117",
  acidLimeSoft: "rgba(59, 130, 246, 0.16)",
  acidLimeBorder: "rgba(96, 165, 250, 0.34)",
  signalOrange: "#F87171",
  signalOrangeInk: "#0F1117",
  signalOrangeSoft: "rgba(248, 113, 113, 0.15)",
  signalOrangeBorder: "rgba(248, 113, 113, 0.36)",
  signalCyan: "#34D399",
  signalCyanInk: "#0F1117",
  signalCyanText: "#38BDF8",
  signalCyanSoft: "rgba(52, 211, 153, 0.14)",
  signalCyanBorder: "rgba(52, 211, 153, 0.34)",
  amber: "#FBBF24",
  amberInk: "#0F1117",
  amberSoft: "rgba(251, 191, 36, 0.14)",
  amberBorder: "rgba(251, 191, 36, 0.34)",
  neutral: "#94A3B8",
  neutralSoft: "rgba(148, 163, 184, 0.12)",
  neutralBorder: "#333C4F",
  channelPips: { messages: "#38BDF8", partners: "#34D399", journal: "#FBBF24", dressup: "#60A5FA" },
  channelSoftBgs: {
    messages: "rgba(56, 189, 248, 0.14)",
    partners: "rgba(52, 211, 153, 0.14)",
    journal: "rgba(251, 191, 36, 0.14)",
    dressup: "rgba(96, 165, 250, 0.16)",
  },
};

/** Resolves the harmonious native Atmamis Light/Dark outer Assistant Hub palette. */
export function resolveRadioHudPalette(dark: boolean): RadioHudPalette {
  return dark ? DARK_NATIVE_HUB_PALETTE : LIGHT_NATIVE_HUB_PALETTE;
}

export interface TacticalHardFrameProps {
  dark: boolean;
  surfaceTone?: "surface" | "plate" | "recessed" | "lime";
  borderColor?: string;
  accentColor?: string;
  shadowOffset?: number;
  borderWidth?: number;
  cornerSlash?: boolean;
  frameRadius?: number;
  style?: StyleProp<ViewStyle>;
  contentStyle?: StyleProp<ViewStyle>;
  testID?: string;
  children: ReactNode;
}

/** Clean 1px hairline native container card with gentle ambient elevation (zero heavy comic shadow blocks). */
export function TacticalHardFrame({
  dark,
  surfaceTone = "surface",
  borderColor,
  borderWidth = 1,
  frameRadius = 14,
  style,
  contentStyle,
  testID,
  children,
}: TacticalHardFrameProps) {
  const pal = resolveRadioHudPalette(dark);
  const bg =
    surfaceTone === "lime" ? pal.acidLimeSoft
      : surfaceTone === "plate" ? pal.plate
        : surfaceTone === "recessed" ? pal.recessed : pal.surface;
  return (
    <View
      testID={testID}
      style={[
        styles.cardShell,
        {
          backgroundColor: bg,
          borderColor: borderColor || pal.border,
          borderWidth,
          borderRadius: frameRadius,
          shadowColor: pal.dark ? "#000000" : "#0F172A",
          shadowOpacity: pal.dark ? 0.22 : 0.05,
        },
        style,
        contentStyle,
      ]}
    >
      {children}
    </View>
  );
}

export interface TelemetryStampProps {
  palette: RadioHudPalette;
  unitCode: string;
  statusText?: string;
  beaconColor?: string;
  inverted?: boolean;
  testID?: string;
}

/** Compact native status pill (`主助理 · 在线`) with a soft circular indicator dot. */
export function TelemetryStamp({ palette: pal, unitCode, statusText, beaconColor, inverted = false, testID }: TelemetryStampProps) {
  return (
    <View
      testID={testID}
      style={[
        styles.stampPill,
        {
          backgroundColor: inverted ? pal.acidLimeSoft : pal.recessed,
          borderColor: inverted ? pal.acidLimeBorder : pal.border,
        },
      ]}
    >
      <View style={[styles.statusDot, { backgroundColor: beaconColor || pal.signalCyan }]} />
      <Text
        numberOfLines={1}
        style={{
          fontFamily: fonts.bodySemi,
          fontSize: 10.5,
          color: inverted ? pal.acidLime : pal.telemetryInk,
        }}
      >
        {statusText ? `${unitCode} · ${statusText}` : unitCode}
      </Text>
    </View>
  );
}

export interface SlantedAccentBarProps {
  color: string;
  stripeColor?: string;
  height?: number;
  stripeCount?: number;
  style?: StyleProp<ViewStyle>;
}

/** Minimal rounded hairline accent bar retained for backwards API compatibility. */
export function SlantedAccentBar({ color, height = 3, style }: SlantedAccentBarProps) {
  const safeHeight = Math.max(2, Math.min(4, Math.trunc(height)));
  return (
    <View pointerEvents="none" style={[styles.accentLineTrack, { height: safeHeight }, style]}>
      <View style={[styles.accentLineFill, { backgroundColor: color, height: safeHeight }]} />
    </View>
  );
}

export interface PerforatedTicketHeaderProps {
  palette: RadioHudPalette;
  tag: string;
  title: string;
  rightMeta?: string;
  accentColor?: string;
  testID?: string;
}

/** Clean native section header with subtle tinted count pill and 1px hairline divider. */
export function PerforatedTicketHeader({ palette: pal, tag, title, rightMeta, testID }: PerforatedTicketHeaderProps) {
  return (
    <View testID={testID} style={[styles.sectionHead, { borderBottomColor: pal.border }]}>
      <View style={[styles.sectionTag, { backgroundColor: pal.acidLimeSoft, borderColor: pal.acidLimeBorder }]}>
        <Text style={{ fontFamily: fonts.bodySemi, fontSize: 10.5, color: pal.acidLime }}>{tag}</Text>
      </View>
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontFamily: fonts.bodyBold, fontSize: 13, color: pal.ink }}>{title}</Text>
      {rightMeta ? (
        <Text numberOfLines={1} style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: pal.mutedInk }}>{rightMeta}</Text>
      ) : null}
    </View>
  );
}

export interface TacticalInstrumentKeyProps {
  palette: RadioHudPalette;
  icon: MciIconName;
  accessibilityLabel: string;
  testID: string;
  onPress: () => void;
  category?: "collab" | "workspace" | "alert" | "settings";
  active?: boolean;
  alertColor?: string | null;
  alertDotTestID?: string;
  liveDotColor?: string | null;
  reducedMotion: boolean;
}

/** Refined native circular topbar icon button classified by functional role with 1px hairline border and subtle status beacon. */
export function TacticalInstrumentKey({
  palette: pal,
  icon,
  accessibilityLabel,
  testID,
  onPress,
  category,
  active = false,
  alertColor = null,
  alertDotTestID,
  liveDotColor = null,
  reducedMotion,
}: TacticalInstrumentKeyProps) {
  const dotColor = alertColor || liveDotColor;
  const hasAlertTint = Boolean(alertColor);
  const iconColor = hasAlertTint
    ? pal.signalOrange
    : active
      ? pal.acidLime
      : category === "settings"
        ? pal.mutedInk
        : pal.ink;
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      hitSlop={4}
      onPress={onPress}
      style={({ pressed }) => {
        const faceBg = hasAlertTint
          ? (pressed ? pal.platePressed : pal.signalOrangeSoft)
          : active
            ? pal.acidLimeSoft
            : pressed
              ? pal.platePressed
              : pal.plate;
        const rimColor = hasAlertTint
          ? pal.signalOrangeBorder
          : active
            ? pal.acidLimeBorder
            : pal.border;
        return [
          styles.keyButton,
          {
            backgroundColor: faceBg,
            borderColor: rimColor,
            shadowColor: pal.dark ? "#000000" : "#0F172A",
            shadowOpacity: pal.dark ? 0.18 : 0.04,
            transform: [{ scale: pressed && !reducedMotion ? 0.95 : 1 }],
          },
        ];
      }}
    >
      {({ pressed }) => {
        const faceBg = hasAlertTint
          ? (pressed ? pal.platePressed : pal.signalOrangeSoft)
          : active
            ? pal.acidLimeSoft
            : pressed
              ? pal.platePressed
              : pal.plate;
        return (
          <>
            <MaterialCommunityIcons name={icon} size={19} color={iconColor} />
            {dotColor ? (
              <View testID={alertColor ? alertDotTestID : undefined} style={[styles.keyBeaconDot, { backgroundColor: dotColor, borderColor: faceBg }]} />
            ) : null}
          </>
        );
      }}
    </Pressable>
  );
}

const TELEMETRY_CODE_LABELS: Record<RadioTelemetryBarProps["code"], string> = {
  OFFLINE: "离线",
  ALERT: "待确认",
  WAIT: "待输入",
  SYNC: "执行中",
  LIVE: "在线",
  IDLE: "待命",
};

export interface RadioTelemetryBarProps {
  palette: RadioHudPalette;
  code: "OFFLINE" | "ALERT" | "WAIT" | "SYNC" | "LIVE" | "IDLE";
  kind: "live" | "sync" | "waiting" | "urgent" | "idle";
  statusText: string;
  hostReadout: string;
  onPress?: () => void;
  accessibilityLabel?: string;
  testID?: string;
}

/** Clean native status summary strip with 1px hairline border, soft tinted status pill, and interactive host badge. */
export function RadioTelemetryBar({
  palette: pal,
  code,
  kind,
  statusText,
  hostReadout,
  onPress,
  accessibilityLabel,
  testID = "mobile-hud-telemetry-strip",
}: RadioTelemetryBarProps) {
  const pill =
    kind === "urgent" ? { bg: pal.signalOrangeSoft, fg: pal.signalOrange, rim: pal.signalOrangeBorder, pip: pal.signalOrange }
      : kind === "waiting" ? { bg: pal.amberSoft, fg: pal.amber, rim: pal.amberBorder, pip: pal.amber }
        : kind === "sync" ? { bg: pal.acidLimeSoft, fg: pal.acidLime, rim: pal.acidLimeBorder, pip: pal.acidLime }
          : kind === "live" ? { bg: pal.signalCyanSoft, fg: pal.signalCyan, rim: pal.signalCyanBorder, pip: pal.signalCyan }
            : { bg: pal.plate, fg: pal.mutedInk, rim: pal.border, pip: pal.neutral };

  const body = (
    <>
      <View style={[styles.telemetryPill, { backgroundColor: pill.bg, borderColor: pill.rim }]}>
        <View style={[styles.statusDot, { backgroundColor: pill.pip }]} />
        <Text style={{ fontFamily: fonts.bodySemi, fontSize: 10.5, color: pill.fg }}>
          {TELEMETRY_CODE_LABELS[code]}
        </Text>
      </View>
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontFamily: fonts.bodySemi, fontSize: 12, color: pal.ink }}>
        {statusText}
      </Text>
      <View style={[styles.hostChip, { backgroundColor: pal.plate, borderColor: pal.border }]}>
        <Text numberOfLines={1} style={{ fontFamily: fonts.bodySemi, fontSize: 10.5, color: pal.mutedInk }}>
          {hostReadout}
        </Text>
      </View>
      {onPress ? <MaterialCommunityIcons name="chevron-right" size={14} color={pal.mutedInk} /> : null}
    </>
  );

  if (onPress) {
    return (
      <Pressable
        testID={testID}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel || `${statusText}，${hostReadout}`}
        onPress={onPress}
        style={({ pressed }) => [
          styles.telemetryBar,
          { backgroundColor: pressed ? pal.platePressed : pal.surface, borderColor: pal.border },
        ]}
      >
        {body}
      </Pressable>
    );
  }

  return (
    <View testID={testID} style={[styles.telemetryBar, { backgroundColor: pal.surface, borderColor: pal.border }]}>
      {body}
    </View>
  );
}

const styles = StyleSheet.create({
  cardShell: {
    overflow: "hidden",
    shadowOffset: { width: 0, height: 2 },
    shadowRadius: 8,
    elevation: 1,
  },
  stampPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: 1,
    alignSelf: "flex-start",
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  accentLineTrack: {
    flexDirection: "row",
    alignItems: "center",
    overflow: "hidden",
  },
  accentLineFill: {
    width: 18,
    borderRadius: 999,
    opacity: 0.72,
  },
  sectionHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingBottom: 8,
    borderBottomWidth: 1,
  },
  sectionTag: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: 1,
  },
  keyButton: {
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    shadowOffset: { width: 0, height: 1 },
    shadowRadius: 4,
    elevation: 1,
    position: "relative",
  },
  keyBeaconDot: {
    position: "absolute",
    right: 6,
    top: 6,
    width: 8,
    height: 8,
    borderRadius: 4,
    borderWidth: 1.5,
  },
  telemetryBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginTop: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 11,
    borderWidth: 1,
  },
  telemetryPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: 1,
  },
  hostChip: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: 1,
  },
});
