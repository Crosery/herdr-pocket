import { Pressable, type ViewStyle } from "react-native";
import { Text } from "react-native-paper";
import { formatTerminalModelButtonLabel } from "../lib/terminalModeUi";
import { usePalette } from "../theme/theme";
import { fonts } from "../theme/tokens";
import { ModelBrandIcon } from "./ModelBrandIcon";

export function MobileTerminalModelButton({
  active,
  online,
  model,
  provider,
  keyStyle,
  onPress,
}: {
  active: boolean;
  online: boolean;
  model?: string;
  provider?: string;
  keyStyle: ViewStyle;
  onPress: () => void;
}) {
  const p = usePalette();
  return (
    <Pressable
      disabled={!online}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel="切换模型"
      style={({ pressed }) => [
        keyStyle,
        {
          flexDirection: "row",
          gap: 5,
          maxWidth: 168,
          backgroundColor: pressed || active ? p.accentContainer : p.surface,
          borderWidth: 1,
          borderColor: active ? p.primary : p.divider,
          opacity: online ? 1 : 0.5,
          transform: [{ scale: pressed ? 0.94 : 1 }],
        },
      ]}
    >
      <ModelBrandIcon model={model} provider={provider} size={14} color={active ? p.accentText : p.ink} />
      <Text
        numberOfLines={1}
        ellipsizeMode="middle"
        style={{
          fontFamily: model ? fonts.mono : fonts.bodySemi,
          fontSize: 12.5,
          color: active ? p.accentText : p.ink,
          flexShrink: 1,
        }}
      >
        {formatTerminalModelButtonLabel(model)}
      </Text>
    </Pressable>
  );
}
