import { View } from "react-native";
import { Text } from "react-native-paper";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";
import { Mascot } from "./Mascot";

/** Full-screen pairing or demo-entry confirmation overlay shown briefly before entering the app. */
export function PairSuccess({
  title = "配对成功",
  sub,
  badge,
}: {
  title?: string;
  sub?: string;
  badge?: string;
}) {
  const p = usePalette();
  return (
    <View
      accessibilityLiveRegion="assertive"
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        alignItems: "center",
        justifyContent: "center",
        gap: space.md,
        paddingHorizontal: space.xl,
        backgroundColor: p.page,
      }}
    >
      <Mascot mood="yay" size={180} />
      {badge ? (
        <View
          style={{
            backgroundColor: p.accentContainer,
            borderWidth: 1,
            borderColor: p.accentBorder,
            borderRadius: radius.pill,
            paddingHorizontal: space.md,
            paddingVertical: space.xs,
          }}
        >
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: p.accentText }}>{badge}</Text>
        </View>
      ) : null}
      <Text style={{ fontFamily: fonts.cute, fontSize: 26, lineHeight: 34, color: p.ink, textAlign: "center" }}>
        {title}
      </Text>
      {sub ? (
        <Text style={{ color: p.muted, textAlign: "center", lineHeight: 21 }}>{sub}</Text>
      ) : null}
    </View>
  );
}
