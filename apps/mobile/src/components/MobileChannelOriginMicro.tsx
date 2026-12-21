/**
 * Single-source quiet, borderless cross-channel micro-indicator rendered inline inside
 * Mobile assistant message bottom metadata rows.
 */
import { memo, useMemo } from "react";
import { View } from "react-native";
import { Text } from "react-native-paper";
import type { AssistantOrigin } from "@herdr-pocket/protocol";
import {
  formatMobileOriginMicroIndicator,
  resolveMobileOriginDotColorKey,
} from "../lib/assistantInlineProse";
import { fonts, type Palette } from "../theme/tokens";

export type MobileChannelOriginMicroPalette = Pick<
  Palette,
  "faint" | "muted" | "mint" | "sky" | "accentText" | "lavender" | "error"
>;

export const MobileChannelOriginMicro = memo(function MobileChannelOriginMicro({
  origin,
  role,
  palette,
}: {
  origin?: AssistantOrigin;
  role?: "user" | "assistant";
  palette: MobileChannelOriginMicroPalette;
}) {
  const label = useMemo(() => formatMobileOriginMicroIndicator(origin, role), [origin, role]);
  if (!label) return null;
  const dotColor = palette[resolveMobileOriginDotColorKey(origin?.channel)];
  return (
    <View
      testID="assistant-origin-tag"
      style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 1 }}
    >
      <View style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: dotColor }} />
      <Text numberOfLines={1} style={{ color: palette.faint, fontSize: 11, fontFamily: fonts.bodySemi, flexShrink: 1 }}>
        {label}
      </Text>
    </View>
  );
});
