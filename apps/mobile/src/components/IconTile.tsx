import { Pressable } from "react-native";
import { usePalette } from "../theme/theme";
import { CuteIcon, type CuteIconName } from "./icons";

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
