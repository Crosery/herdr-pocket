/**
 * Responsive wrapping marketplace tab bar for Mobile `assistant-config/plugins`.
 * Replaces the horizontal ScrollView that clipped `已安装` and hid `扩展源` on 390px viewports.
 * Pure presentational component with injected theme tokens and >= 44dp touch targets.
 */
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";

export interface MarketTabItem<T extends string> {
  value: T;
  label: string;
  a11y?: string;
}

export interface MobileMarketTabBarPalette {
  dark?: boolean;
  segmentedTrack?: string;
  surface: string;
  surface2: string;
  divider: string;
  accentText: string;
  muted: string;
  shadow?: string;
}

export interface MobileMarketTabBarProps<T extends string> {
  segments: readonly MarketTabItem<T>[];
  value: T;
  onChange: (next: T) => void;
  palette: MobileMarketTabBarPalette;
  fonts?: { bodyBold?: string };
  radius?: { md?: number; sm?: number };
}

export const MARKET_TAB_ROW_BASIS = "30%" as const;
export const MARKET_TAB_MIN_TOUCH_HEIGHT_DP = 44;
export const MARKET_TAB_GAP_PX = 6;
export const MARKET_TAB_TRACK_PAD_PX = 4;
export const MARKET_TAB_ITEM_PAD_X_PX = 8;

export function computeMarketTabWidthPx(
  containerWidthPx: number,
  columns = 3,
): number {
  const safeCols = Math.max(1, columns);
  const innerTrack = Math.max(0, containerWidthPx - MARKET_TAB_TRACK_PAD_PX * 2);
  const totalGaps = MARKET_TAB_GAP_PX * (safeCols - 1);
  return Math.max(0, (innerTrack - totalGaps) / safeCols);
}

export function MobileMarketTabBar<T extends string>({
  segments,
  value,
  onChange,
  palette: p,
  fonts,
  radius,
}: MobileMarketTabBarProps<T>) {
  return (
    <View
      testID="mobile-marketplace-tab-bar"
      accessibilityRole="tablist"
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        gap: MARKET_TAB_GAP_PX,
        padding: MARKET_TAB_TRACK_PAD_PX,
        borderRadius: radius?.md ?? 16,
        backgroundColor: p.segmentedTrack ?? p.surface2,
        width: "100%",
      }}
    >
      {segments.map((s) => {
        const on = s.value === value;
        return (
          <Pressable
            key={s.value}
            testID={`seg-${s.value}`}
            accessibilityRole="tab"
            accessibilityState={{ selected: on }}
            accessibilityLabel={s.a11y ?? s.label}
            onPress={() => onChange(s.value)}
            style={({ pressed }) => ({
              flexGrow: 1,
              flexShrink: 1,
              flexBasis: MARKET_TAB_ROW_BASIS,
              minWidth: 0,
              minHeight: MARKET_TAB_MIN_TOUCH_HEIGHT_DP,
              alignItems: "center",
              justifyContent: "center",
              paddingHorizontal: MARKET_TAB_ITEM_PAD_X_PX,
              paddingVertical: 8,
              borderRadius: radius?.sm ?? 12,
              backgroundColor: on
                ? p.surface
                : pressed
                  ? p.dark
                    ? p.surface2
                    : p.divider
                  : "transparent",
              borderWidth: on ? 1 : 0,
              borderColor: on ? p.divider : "transparent",
              ...(on && !p.dark && p.shadow
                ? {
                    shadowColor: p.shadow,
                    shadowOpacity: 0.12,
                    shadowRadius: 5,
                    shadowOffset: { width: 0, height: 1 },
                    elevation: 1,
                  }
                : {}),
            })}
          >
            <Text
              numberOfLines={1}
              style={{
                flexShrink: 1,
                minWidth: 0,
                color: on ? p.accentText : p.muted,
                fontFamily: fonts?.bodyBold,
                fontWeight: on ? "700" : "600",
                fontSize: 13,
              }}
            >
              {s.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
