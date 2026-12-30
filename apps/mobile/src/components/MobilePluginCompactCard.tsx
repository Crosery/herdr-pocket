import type { ReactNode } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { PluginReadinessVisualTone } from "@herdr-pocket/protocol";

export interface MobilePluginCompactPalette {
  dark?: boolean;
  ink: string;
  muted: string;
  faint?: string;
  primary: string;
  onPrimary: string;
  divider: string;
  surface: string;
  surface2: string;
  accentText: string;
  accentContainer?: string;
  warn?: string;
  warnContainer?: string;
  error?: string;
  errorContainer?: string;
}

export interface MobilePluginCompactCardProps {
  palette: MobilePluginCompactPalette;
  testID?: string;
  pressTestID?: string;
  iconName: string;
  iconAudience?: "assistant" | "shared" | "notification";
  title: string;
  official?: boolean;
  statusLabel?: string;
  statusTone?: PluginReadinessVisualTone;
  statusTestID?: string;
  subtitle: string;
  categoryLabel?: string;
  actionLabel?: string;
  rightSlot?: ReactNode;
  footer?: ReactNode;
  accessibilityLabel?: string;
  onPress?: () => void;
}

export function resolveCompactIconColors(
  audience: "assistant" | "shared" | "notification",
  p: MobilePluginCompactPalette,
): { bg: string; fg: string } {
  const isDark = p.dark ?? /^#[0123]/i.test(p.surface.trim());
  if (audience === "shared") {
    return isDark
      ? { bg: "rgba(99,102,241,0.20)", fg: "#A5B4FC" }
      : { bg: "rgba(79,70,229,0.10)", fg: "#4338CA" };
  }
  if (audience === "notification") {
    return isDark
      ? { bg: "rgba(250,204,21,0.18)", fg: "#FDE047" }
      : { bg: "rgba(217,119,6,0.11)", fg: "#B45309" };
  }
  return isDark
    ? { bg: "rgba(244,63,94,0.18)", fg: "#FDA4AF" }
    : { bg: "rgba(225,29,72,0.10)", fg: "#BE185D" };
}

export function resolveCompactToneColors(
  tone: PluginReadinessVisualTone,
  p: MobilePluginCompactPalette,
): { bg: string; fg: string } {
  const isDark = p.dark ?? /^#[0123]/i.test(p.surface.trim());
  if (tone === "mint") {
    return {
      bg: p.accentContainer ?? (isDark ? "rgba(244,63,94,0.18)" : "rgba(225,29,72,0.10)"),
      fg: p.accentText,
    };
  }
  if (tone === "sky") {
    return isDark
      ? { bg: "rgba(56,189,248,0.16)", fg: "#38BDF8" }
      : { bg: "rgba(3,105,161,0.10)", fg: "#0369A1" };
  }
  if (tone === "warn") {
    return {
      bg: p.warnContainer ?? (isDark ? "rgba(250,204,21,0.16)" : "rgba(161,98,7,0.11)"),
      fg: p.warn ?? (isDark ? "#FACC15" : "#A16207"),
    };
  }
  if (tone === "blush") {
    return {
      bg: p.errorContainer ?? (isDark ? "rgba(251,113,133,0.18)" : "rgba(185,28,28,0.10)"),
      fg: p.error ?? (isDark ? "#FB7185" : "#B91C1C"),
    };
  }
  return { bg: p.surface2, fg: p.muted };
}

/**
 * Compact, high-density plugin list row/card (~74px tall) designed so mobile first screens
 * display multiple plugins simultaneously with 1 icon, 1 title, 1 honest status pill,
 * 1 concise subtitle/next-step, and 1 clear primary action.
 */
export function MobilePluginCompactCard({
  palette: p,
  testID,
  pressTestID,
  iconName,
  iconAudience = "assistant",
  title,
  official = true,
  statusLabel,
  statusTone = "neutral",
  statusTestID,
  subtitle,
  categoryLabel,
  actionLabel,
  rightSlot,
  footer,
  accessibilityLabel,
  onPress,
}: MobilePluginCompactCardProps) {
  const iconColors = resolveCompactIconColors(iconAudience, p);
  const pillColors = resolveCompactToneColors(statusTone, p);

  const mainContent = (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 11, flex: 1, minWidth: 0 }}>
      <View
        style={{
          width: 40,
          height: 40,
          borderRadius: 10,
          backgroundColor: iconColors.bg,
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        <MaterialCommunityIcons name={iconName as never} size={20} color={iconColors.fg} />
      </View>

      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "nowrap" }}>
          <Text numberOfLines={1} style={{ fontSize: 14.5, fontWeight: "700", color: p.ink, flexShrink: 1 }}>
            {title}
          </Text>
          {official ? (
            <MaterialCommunityIcons name="check-decagram-outline" size={13.5} color={p.faint ?? p.muted} />
          ) : null}
          {statusLabel ? (
            <View
              testID={statusTestID}
              style={{
                paddingHorizontal: 7,
                paddingVertical: 1.5,
                borderRadius: 999,
                backgroundColor: pillColors.bg,
                maxWidth: "56%",
                flexShrink: 1,
              }}
            >
              <Text numberOfLines={1} style={{ fontSize: 10.5, fontWeight: "600", color: pillColors.fg }}>
                {statusLabel}
              </Text>
            </View>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {categoryLabel ? (
            <Text numberOfLines={1} style={{ fontSize: 11, color: p.faint ?? p.muted, flexShrink: 0 }}>
              {`${categoryLabel} ·`}
            </Text>
          ) : null}
          <Text numberOfLines={1} style={{ fontSize: 12, lineHeight: 16, color: p.muted, flex: 1 }}>
            {subtitle}
          </Text>
        </View>
      </View>
    </View>
  );

  const trailingAction = rightSlot ?? (
    actionLabel ? (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 2,
          paddingHorizontal: 9,
          height: 28,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: p.divider,
          backgroundColor: p.surface2,
          flexShrink: 0,
        }}
      >
        <Text style={{ fontSize: 11.5, fontWeight: "600", color: p.ink }}>{actionLabel}</Text>
        <MaterialCommunityIcons name="chevron-right" size={14} color={p.faint ?? p.muted} />
      </View>
    ) : (
      <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint ?? p.muted} />
    )
  );

  return (
    <View
      testID={testID}
      style={{
        borderRadius: 12,
        borderWidth: 1,
        borderColor: p.divider,
        backgroundColor: p.surface,
        paddingHorizontal: 12,
        paddingVertical: 10,
        gap: footer ? 8 : 0,
      }}
    >
      {onPress && !rightSlot ? (
        <Pressable
          testID={pressTestID}
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel ?? `${title} ${statusLabel ?? ""} ${actionLabel ?? ""}`.trim()}
          onPress={onPress}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            opacity: pressed ? 0.85 : 1,
          })}
        >
          {mainContent}
          {trailingAction}
        </Pressable>
      ) : (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
          {onPress ? (
            <Pressable
              testID={pressTestID}
              accessibilityRole="button"
              accessibilityLabel={accessibilityLabel ?? `${title} ${statusLabel ?? ""}`.trim()}
              onPress={onPress}
              style={({ pressed }) => ({ flex: 1, minWidth: 0, opacity: pressed ? 0.85 : 1 })}
            >
              {mainContent}
            </Pressable>
          ) : (
            mainContent
          )}
          <View style={{ flexShrink: 0 }}>{trailingAction}</View>
        </View>
      )}
      {footer ? <View style={{ gap: 6 }}>{footer}</View> : null}
    </View>
  );
}

/** Single circular back button mounted inside Stack.Screen headerLeft for plugin detail pages. */
export function MobilePluginDetailBackButton({
  palette: p,
  onPress,
}: {
  palette: MobilePluginCompactPalette;
  onPress: () => void;
}) {
  return (
    <Pressable
      testID="mobile-sdk-plugin-detail-back"
      accessibilityRole="button"
      accessibilityLabel="返回插件列表"
      onPress={onPress}
      style={{
        width: 40,
        height: 40,
        borderRadius: 20,
        backgroundColor: p.surface,
        borderWidth: 1,
        borderColor: p.divider,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <MaterialCommunityIcons name="chevron-left" size={22} color={p.ink} />
    </Pressable>
  );
}

/** Single-row horizontal audience filter (never wraps onto a 3rd row on 360-390px screens). */
export function MobilePluginAudienceBar({
  palette: p,
  value,
  counts,
  onChange,
}: {
  palette: MobilePluginCompactPalette;
  value: "all" | "assistant" | "shared";
  counts: { all: number; assistant: number; shared: number };
  onChange: (next: "all" | "assistant" | "shared") => void;
}) {
  const tabs = [
    ["all", "全部插件", counts.all, "view-grid-outline"],
    ["assistant", "小羊专属", counts.assistant, "auto-fix"],
    ["shared", "通用能力", counts.shared, "layers-outline"],
  ] as const;

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      testID="mobile-marketplace-audience-filter"
      accessibilityRole="tablist"
      style={{ borderBottomWidth: 1, borderBottomColor: p.divider }}
      contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 16 }}
    >
      {tabs.map(([id, label, count, iconName]) => {
        const active = value === id;
        return (
          <Pressable
            key={id}
            testID={`mobile-audience-${id}`}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            onPress={() => onChange(id)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingHorizontal: 2,
              paddingTop: 4,
              paddingBottom: 8,
              marginBottom: -1,
              borderRadius: 0,
              borderWidth: 0,
              borderBottomWidth: 2,
              borderBottomColor: active ? p.ink : "transparent",
              backgroundColor: "transparent",
            }}
          >
            <MaterialCommunityIcons name={iconName as never} size={14} color={active ? p.ink : p.muted} />
            <Text style={{ fontSize: 13, fontWeight: active ? "700" : "600", color: active ? p.ink : p.muted }}>
              {label}
            </Text>
            <Text style={{ fontSize: 11.5, color: active ? p.muted : p.faint ?? p.muted }}>
              {String(count)}
            </Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}
