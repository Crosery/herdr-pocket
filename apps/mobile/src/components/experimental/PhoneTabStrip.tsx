import { memo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { CuteIcon, type CuteIconName } from "../icons";
import { PHONE_LABELS, phoneSlots, type PhoneBadges, type PhoneSlot, type PhoneTab } from "../../lib/phoneNavigation";
import { LIQUID_GLASS_METRICS } from "../../theme/glassTokens";
import { usePalette } from "../../theme/theme";
import { fonts, radius } from "../../theme/tokens";

const icons: Record<PhoneSlot, CuteIconName> = {
  agents: "robot",
  assistant: "chat",
  devices: "laptop",
  settings: "gear",
};

export function phoneRoute(id: PhoneSlot) {
  return id === "assistant" ? "index" : id;
}

export function PhoneIcon({ id, color, selected = false }: { id: PhoneSlot; color: string; selected?: boolean }) {
  const p = usePalette();
  return <CuteIcon name={icons[id]} size={22} color={color} fill={selected ? p.accentContainer : "none"} strokeWidth={selected ? 2.15 : 1.8} />;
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

/** Fixed 4-tab bottom navigation strip (`会话 / 助理 / 设备 / 设置`). */
export const PhoneTabStrip = memo(function PhoneTabStrip({
  order,
  active,
  counts,
  height,
  onSelect,
  onHold,
}: {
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
      style={{
        height,
        flexDirection: "row",
        alignItems: "center",
        width: "100%",
        paddingHorizontal: LIQUID_GLASS_METRICS.tabCapsuleInnerPad,
        paddingVertical: LIQUID_GLASS_METRICS.tabCapsuleInnerPad,
        gap: 2,
      }}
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
            <Text numberOfLines={1} maxFontSizeMultiplier={1.3} style={{ fontFamily: selected ? fonts.bodyBold : fonts.bodySemi, fontSize: 10.5, color }}>
              {label}
            </Text>
          </>
        );
        const activePillStyle = selected
          ? {
              backgroundColor: p.accentContainer,
              borderColor: p.accentBorder,
              borderWidth: StyleSheet.hairlineWidth,
            }
          : null;
        return onSelect ? (
          <Pressable
            key={id}
            testID={`${prefix}-${route}`}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            accessibilityLabel={badge > 0 ? `${label}，${badge} 条待处理` : label}
            onPress={() => onSelect(id)}
            onLongPress={onHold ? () => onHold(id) : undefined}
            style={({ pressed }) => [styles.slot, activePillStyle, { opacity: pressed ? 0.68 : 1 }]}
          >
            {contents}
          </Pressable>
        ) : (
          <View key={id} testID={`${prefix}-${route}`} style={[styles.slot, activePillStyle]}>{contents}</View>
        );
      })}
    </View>
  );
});

const styles = StyleSheet.create({
  slot: { flex: 1, height: "100%", borderRadius: radius.pill, alignItems: "center", justifyContent: "center", gap: 2, minWidth: 0 },
  icon: { width: 22, height: 22, alignItems: "center", justifyContent: "center" },
  corner: { position: "absolute", right: -14, top: -5 },
  badge: { alignItems: "center", justifyContent: "center", minWidth: 18, height: 18, paddingHorizontal: 3, borderRadius: radius.pill, borderWidth: 1 },
});
