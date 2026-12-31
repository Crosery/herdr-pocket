import { memo, useEffect, useState } from "react";
import { Image, StyleSheet, View, type ImageSourcePropType } from "react-native";
import { Text } from "react-native-paper";
import { pickMobilePhoneAvatarInitial, type MobilePhoneAvatarKind } from "../lib/mobilePhoneAvatars";
import type { MobilePhoneSkinPalette } from "../lib/mobilePhoneSkins";
import { fonts } from "../theme/tokens";

export interface MobilePhoneAvatarProps {
  uri?: string;
  localSource?: ImageSourcePropType;
  name?: string;
  kind?: MobilePhoneAvatarKind;
  size?: number;
  skin: MobilePhoneSkinPalette;
  testID?: string;
}

/**
 * Circular avatar primitive for the Mobile Companion Phone (Android & iOS):
 * - Renders a circular `<Image>` when a real remote URI or local companion poster is provided.
 * - Falls back gracefully (when absent or on load error) to a high-contrast circular monogram
 *   badge using Light/Dark skin tokens (never blank or emoji).
 */
export const MobilePhoneAvatar = memo(function MobilePhoneAvatar({
  uri,
  localSource,
  name,
  kind = "external",
  size = 22,
  skin,
  testID,
}: MobilePhoneAvatarProps) {
  const cleanUri = typeof uri === "string" && uri.trim() ? uri.trim() : undefined;
  const [broken, setBroken] = useState(false);

  useEffect(() => {
    setBroken(false);
  }, [cleanUri]);

  const radius = Math.round(size / 2);
  const frameStyle = {
    width: size,
    height: size,
    borderRadius: radius,
    borderColor: skin.line,
  };

  if ((cleanUri && !broken) || localSource) {
    return (
      <Image
        testID={testID}
        source={cleanUri && !broken ? { uri: cleanUri } : localSource!}
        resizeMode="cover"
        fadeDuration={0}
        onError={() => { if (cleanUri) setBroken(true); }}
        style={[styles.img, frameStyle, { backgroundColor: skin.surfaceSoft }]}
      />
    );
  }

  const bg =
    kind === "owner"
      ? skin.unreadSoft
      : kind === "group" || kind === "assistant"
        ? skin.onlineSoft
        : skin.surfaceSoft;
  const fg =
    kind === "owner"
      ? skin.unread
      : kind === "group" || kind === "assistant"
        ? skin.online
        : skin.ink;
  const initial = pickMobilePhoneAvatarInitial(name, kind);

  return (
    <View
      testID={testID}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.fallback, frameStyle, { backgroundColor: bg }]}
    >
      <Text
        style={{
          fontFamily: fonts.bodyBold,
          fontSize: Math.max(10, Math.round(size * 0.46)),
          lineHeight: Math.max(12, Math.round(size * 0.56)),
          color: fg,
        }}
      >
        {initial}
      </Text>
    </View>
  );
});

const styles = StyleSheet.create({
  img: { borderWidth: 1, overflow: "hidden" },
  fallback: { borderWidth: 1, alignItems: "center", justifyContent: "center", overflow: "hidden" },
});
