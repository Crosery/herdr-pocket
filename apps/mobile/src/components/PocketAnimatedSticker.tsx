import { memo, useMemo } from "react";
import {
  Image,
  Platform,
  View,
  type ImageResizeMode,
  type ImageSourcePropType,
  type ImageStyle,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { PocketAnimatedImageView } from "../../modules/pocket-native";

export function resolveAnimatedAssetUri(source: ImageSourcePropType | null | undefined): string | null {
  if (!source) return null;
  try {
    const resolved = Image.resolveAssetSource(source);
    return resolved?.uri?.trim() || null;
  } catch {
    return null;
  }
}

function mapResizeModeToContentMode(resizeMode: ImageResizeMode): "cover" | "contain" | "stretch" {
  if (resizeMode === "contain") return "contain";
  if (resizeMode === "stretch") return "stretch";
  return "cover";
}

/**
 * Renders animated `.webp` stickers/faces via native `PocketAnimatedImageView` (Apple ImageIO +
 * CAKeyframeAnimation) on iOS when available so iOS never freezes animated WebP on frame 0,
 * while seamlessly falling back to React Native `<Image>` on Android/Web or older binaries.
 */
export const PocketAnimatedSticker = memo(function PocketAnimatedSticker({
  source,
  paused = false,
  resizeMode = "contain",
  style,
  accessible,
  accessibilityLabel,
}: {
  source: ImageSourcePropType;
  paused?: boolean;
  resizeMode?: ImageResizeMode;
  style?: StyleProp<ImageStyle>;
  accessible?: boolean;
  accessibilityLabel?: string;
}) {
  const nativeUri = useMemo(
    () => (Platform.OS === "ios" && PocketAnimatedImageView ? resolveAnimatedAssetUri(source) : null),
    [source],
  );
  const NativeAnimatedView = PocketAnimatedImageView;
  if (Platform.OS === "ios" && NativeAnimatedView && nativeUri) {
    return (
      <View
        accessible={accessible}
        accessibilityRole={accessible ? "image" : undefined}
        accessibilityLabel={accessibilityLabel}
        style={style as StyleProp<ViewStyle>}
      >
        <NativeAnimatedView
          uri={nativeUri}
          paused={paused}
          contentMode={mapResizeModeToContentMode(resizeMode)}
          style={{ width: "100%", height: "100%" }}
        />
      </View>
    );
  }
  return (
    <Image
      source={source}
      resizeMode={resizeMode}
      fadeDuration={0}
      style={style}
      accessible={accessible}
      accessibilityRole={accessible ? "image" : undefined}
      accessibilityLabel={accessibilityLabel}
    />
  );
});
