import { memo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { CuteIcon, type CuteIconName } from "../icons";
import { PHONE_LABELS, phoneSlots, type PhoneBadges, type PhoneSlot, type PhoneTab } from "../../lib/phoneNavigation";
import { usePalette } from "../../theme/theme";
import { fonts, radius } from "../../theme/tokens";

const icons: Record<Exclude<PhoneSlot, "calendar">, CuteIconName> = {
  agents: "robot", assistant: "chat", devices: "laptop", more: "grid",
};
export function phoneRoute(id: PhoneSlot) { return id === "assistant" ? "index" : id; }

export function PhoneIcon({ id, color, selected = false }: { id: PhoneSlot; color: string; selected?: boolean }) {
  const p = usePalette();
  return id === "calendar"
    ? <MaterialCommunityIcons name="calendar-month-outline" size={24} color={color} />
    : <CuteIcon name={icons[id]} size={24} color={color} fill={selected ? p.accentContainer : "none"} strokeWidth={selected ? 2.1 : 1.8} />;
}

export function PhoneBadge({ count, testID }: { count: number; testID?: string }) {
  const p = usePalette();
  if (count <= 0) return null;
  return (
    <View style={[styles.badge, { backgroundColor: p.primary, borderColor: p.surface }]}>
      <Text maxFontSizeMultiplier={1.1} testID={testID} style={{ color: p.onPrimary, fontFamily: fonts.bodyBold, fontSize: 10 }}>
        {count > 99 ? "99+" : count}
      </Text>
    </View>
  );
}

/** Preview uses the exact geometry, colors, icons and slot aggregation of the real bar. */
export const PhoneTabStrip = memo(function PhoneTabStrip({ order, active, counts, height, onSelect, onHold }: {
  order: readonly PhoneTab[];
  active: string;
  counts: PhoneBadges;
  height: number;
  onSelect?: (tab: PhoneSlot) => void;
  onHold?: (tab: PhoneSlot) => void;
}) {
  const p = usePalette();
  const prefix = onSelect ? "experimental-tab" : "phone-preview";
  return (
    <View
      accessibilityRole={onSelect ? "tablist" : undefined}
      testID={prefix + "-strip"}
      style={{ height, flexDirection: "row", alignItems: "stretch", width: "100%" }}
    >
      {phoneSlots(order, active, counts).map(({ id, active: selected, badge }) => {
        const color = selected ? p.accentText : p.muted;
        const label = PHONE_LABELS[id];
        const route = phoneRoute(id);
        const contents = (
          <>
            <View style={styles.icon}>
              <PhoneIcon id={id} color={color} selected={selected} />
              <View style={styles.corner}><PhoneBadge count={badge} testID={`${prefix}-badge-${route}`} /></View>
            </View>
            <Text numberOfLines={1} maxFontSizeMultiplier={1.3} style={{ fontFamily: selected ? fonts.bodyBold : fonts.bodySemi, fontSize: 11, color }}>
              {label}
            </Text>
          </>
        );
        return onSelect ? (
          <Pressable
            key={id} testID={`${prefix}-${route}`} accessibilityRole="tab"
            accessibilityState={{ selected }}
            accessibilityLabel={badge > 0 ? `${label}，${badge} 条待处理` : label}
            onPress={() => onSelect(id)}
            onLongPress={onHold ? () => onHold(id) : undefined}
            style={({ pressed }) => [styles.slot, { opacity: pressed ? 0.62 : 1 }]}
          >{contents}</Pressable>
        ) : <View key={id} testID={`${prefix}-${route}`} style={styles.slot}>{contents}</View>;
      })}
    </View>
  );
});

const styles = StyleSheet.create({
  slot: { flex: 1, alignItems: "center", justifyContent: "center", gap: 3, minWidth: 0 },
  icon: { width: 24, height: 24, alignItems: "center", justifyContent: "center" },
  corner: { position: "absolute", right: -14, top: -5 },
  badge: { alignItems: "center", justifyContent: "center", minWidth: 18, height: 18, paddingHorizontal: 3, borderRadius: radius.pill, borderWidth: 1 },
});
