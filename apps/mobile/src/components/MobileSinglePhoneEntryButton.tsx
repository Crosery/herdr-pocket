import { memo, useMemo } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { MOBILE_PHONE_SIGNALS } from "../lib/mobilePhoneSkins";
import { resolveMobileSinglePhoneEntrySpec } from "../lib/mobilePhoneSources";
import * as pocketMotion from "../theme/pocketMotion";
import { fonts, type Palette } from "../theme/tokens";

export function cardPressScale(pressed: boolean, reducedMotion: boolean, pressedScale = 0.96): number {
  if (typeof pocketMotion.resolveTactilePressScale === "function") {
    return pocketMotion.resolveTactilePressScale(pressed, reducedMotion, pressedScale);
  }
  return pressed && !reducedMotion ? pressedScale : 1;
}

export interface MobileSinglePhoneEntryButtonProps {
  palette: Palette;
  assistantName: string;
  assistantCount?: number;
  unreadCount?: number;
  onPress: () => void;
}

/**
 * T-05 single companion-phone entry trigger: always renders strictly ONE entry button regardless of
 * assistant count (never a stacked multi-avatar side rail); opening the phone preserves chat draft/scroll.
 */
export const MobileSinglePhoneEntryButton = memo(function MobileSinglePhoneEntryButton({
  palette: p,
  assistantName,
  assistantCount = 1,
  unreadCount = 0,
  onPress,
}: MobileSinglePhoneEntryButtonProps) {
  const reducedMotion = pocketMotion.useReducedMotionFlag();
  const spec = useMemo(
    () => resolveMobileSinglePhoneEntrySpec({ assistantName, assistantCount, unreadCount }),
    [assistantName, assistantCount, unreadCount],
  );
  return (
    <Pressable
      testID="mobile-single-phone-entry-btn"
      accessibilityRole="button"
      accessibilityLabel={spec.accessibilityLabel}
      onPress={() => {
        pocketMotion.triggerCommitHaptic?.(reducedMotion);
        onPress();
      }}
      style={({ pressed }) => [
        styles.singleEntryBtn,
        {
          backgroundColor: p.surface,
          borderColor: p.divider,
          transform: [{ scale: cardPressScale(pressed, reducedMotion, 0.96) }],
        },
      ]}
    >
      <MaterialCommunityIcons name="cellphone-message" size={16} color={p.accentText} />
      <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.ink }}>
        {spec.label}
      </Text>
      {spec.unreadBadge ? (
        <View style={[styles.singleEntryBadge, { backgroundColor: MOBILE_PHONE_SIGNALS.orange, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }]}>
          <Text style={{ fontSize: 9, fontFamily: fonts.monoBold, color: MOBILE_PHONE_SIGNALS.orangeInk }}>{spec.unreadBadge}</Text>
        </View>
      ) : null}
    </Pressable>
  );
});

const styles = StyleSheet.create({
  singleEntryBtn: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 11, paddingVertical: 7, borderRadius: 999, borderWidth: 1 },
  singleEntryBadge: { minWidth: 17, height: 16, borderRadius: 5, borderWidth: 1.5, paddingHorizontal: 3.5, alignItems: "center", justifyContent: "center" },
});
