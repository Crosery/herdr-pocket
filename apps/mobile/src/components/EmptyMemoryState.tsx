import { MaterialCommunityIcons } from "@expo/vector-icons";
import { View } from "react-native";
import { Text } from "react-native-paper";
import { usePalette } from "../theme/theme";
import { fonts, space } from "../theme/tokens";
import { PocketButton } from "./pocket";
import { Card } from "./ui";

export function EmptyMemoryState({
  title,
  body,
  actionLabel,
  onAction,
}: {
  title: string;
  body: string;
  actionLabel: string;
  onAction: () => void;
}) {
  const p = usePalette();
  return (
    <Card style={{ padding: space.xl, alignItems: "center", gap: space.sm }}>
      <MaterialCommunityIcons name="graph-outline" size={26} color={p.faint} />
      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink, textAlign: "center" }}>{title}</Text>
      <Text style={{ fontSize: 13, lineHeight: 19, color: p.muted, textAlign: "center" }}>{body}</Text>
      <View style={{ paddingTop: space.xs }}>
        <PocketButton size="sm" onPress={onAction}>
          {actionLabel}
        </PocketButton>
      </View>
    </Card>
  );
}
