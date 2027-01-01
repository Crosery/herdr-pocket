/**
 * Responsive wrapping grid for local ACP harnesses on Mobile `assistant-config/models`.
 * Replaces the horizontal ScrollView that clipped `OpenCode` off-screen on 390px viewports.
 * Pure presentational component with injected theme tokens for clean hermetic testing.
 */
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";

export interface HarnessGridItem {
  id: string;
  label: string;
  shortLabel: string;
  available: boolean;
  probed?: boolean;
  disabled: boolean;
  statusLabel: string;
  isMissing: boolean;
}

export interface MobileModelsHarnessGridPalette {
  primary: string;
  divider: string;
  accentContainer: string;
  surface2: string;
  ink: string;
  muted: string;
}

export interface MobileModelsHarnessGridProps {
  items: readonly HarnessGridItem[];
  activeId: string;
  busy: boolean;
  hiddenCount: number;
  palette: MobileModelsHarnessGridPalette;
  dotColor?: string;
  fonts: { bodyBold?: string; bodySemi?: string };
  pillRadius: number;
  renderAvatar: (id: string) => ReactNode;
  onSelect: (id: string) => void;
  onShowAll: () => void;
}

export function MobileModelsHarnessGrid({
  items,
  activeId,
  busy,
  hiddenCount,
  palette: p,
  dotColor,
  fonts,
  pillRadius,
  renderAvatar,
  onSelect,
  onShowAll,
}: MobileModelsHarnessGridProps) {
  return (
    <View
      testID="mobile-models-harness-grid"
      accessibilityRole="radiogroup"
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "stretch",
        gap: 8,
        width: "100%",
      }}
    >
      {items.map((item) => {
        const active = activeId === item.id;
        const isDisabled = busy || item.disabled;
        return (
          <Pressable
            key={item.id}
            testID={`mobile-models-harness-${item.id}`}
            disabled={isDisabled}
            accessibilityRole="radio"
            accessibilityState={{ checked: active, disabled: isDisabled }}
            accessibilityLabel={item.shortLabel || item.label}
            onPress={() => {
              if (!isDisabled) onSelect(item.id);
            }}
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              minHeight: 44,
              maxWidth: "100%",
              flexShrink: 1,
              paddingHorizontal: 11,
              paddingVertical: 8,
              borderRadius: pillRadius,
              borderWidth: active ? 1.5 : 1,
              borderColor: active ? p.primary : p.divider,
              backgroundColor: active ? p.accentContainer : p.surface2,
              opacity: item.probed && !item.available && item.isMissing && !active ? 0.55 : 1,
            }}
          >
            {renderAvatar(item.id)}
            <Text
              numberOfLines={1}
              style={{
                flexShrink: 1,
                fontSize: 12.5,
                fontFamily: active ? fonts.bodyBold : fonts.bodySemi,
                color: p.ink,
              }}
            >
              {item.shortLabel}
            </Text>
            {item.available ? (
              <View
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 3,
                  backgroundColor: dotColor ?? p.primary,
                  flexShrink: 0,
                }}
              />
            ) : item.probed && !item.isMissing ? (
              <Text
                numberOfLines={1}
                style={{ fontSize: 10.5, color: p.muted, flexShrink: 1 }}
              >
                {item.statusLabel}
              </Text>
            ) : null}
          </Pressable>
        );
      })}
      {hiddenCount > 0 ? (
        <Pressable
          testID="mobile-models-harness-show-all"
          accessibilityRole="button"
          accessibilityLabel={`显示其余 ${hiddenCount} 款智能体`}
          onPress={onShowAll}
          style={{
            minHeight: 44,
            maxWidth: "100%",
            paddingHorizontal: 11,
            paddingVertical: 8,
            borderRadius: pillRadius,
            borderWidth: 1,
            borderColor: p.divider,
            backgroundColor: p.surface2,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text numberOfLines={1} style={{ fontSize: 12, color: p.muted }}>
            其余 {hiddenCount} 款
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
