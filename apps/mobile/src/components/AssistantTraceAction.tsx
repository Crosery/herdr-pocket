import { memo, useMemo } from "react";
import { ActivityIndicator, Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { MobileTraceTimelineEntry } from "../lib/mobileCompanion";
import { assistantTraceBadge } from "../lib/mobileTraceAppearance";
import { fonts, type Palette } from "../theme/tokens";

type ActionProps = {
  palette: Palette;
  entry: MobileTraceTimelineEntry;
  expanded: boolean;
  active: boolean;
  onToggle: (entryId: string) => void;
};

/** Render the action independently of the excerpt so a long result never crowds out its name. */
export const AssistantTraceAction = memo(function AssistantTraceAction({ entry, expanded, active, onToggle, palette: p }: ActionProps) {
  const { icon, title, foreground, background, preview } = useMemo(
    () => assistantTraceBadge(entry, p.dark), [entry, p.dark],
  );
  const failure = entry.status === "error";
  const hint = failure ? preview || "未成功" : preview;
  return (
    <View>
      <Pressable
        testID="assistant-trace-action"
        accessibilityRole={entry.expandable ? "button" : "text"}
        accessibilityLabel={[title, failure ? "未成功" : "", hint === "未成功" ? "" : hint].filter(Boolean).join("，")}
        accessibilityState={entry.expandable ? { expanded, busy: active } : { busy: active }}
        disabled={!entry.expandable}
        onPress={() => onToggle(entry.id)}
        style={({ pressed }) => ({
          flexDirection: "row", alignItems: "center", gap: 8, minHeight: 32, paddingVertical: 4,
          opacity: pressed && entry.expandable ? 0.65 : 1,
        })}
      >
        <View style={{
          width: 20, height: 20, borderRadius: 6, alignItems: "center", justifyContent: "center",
          backgroundColor: background,
        }}>
          {active ? <ActivityIndicator size={13} color={foreground} />
            : <MaterialCommunityIcons name={icon} size={15} color={foreground} />}
        </View>
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "baseline" }}>
          <Text
            numberOfLines={1}
            style={{
              maxWidth: hint ? "66%" : "100%", color: failure ? p.error : p.ink,
              fontFamily: fonts.bodyBold, fontSize: 13.5, lineHeight: 20, letterSpacing: 0.25,
            }}
          >{title}</Text>
          {hint ? (
            <Text
              numberOfLines={1}
              ellipsizeMode="tail"
              style={{ flex: 1, minWidth: 0, fontFamily: fonts.mono, fontSize: 12.5, lineHeight: 20, color: p.muted }}
            >{" · "}{hint}</Text>
          ) : null}
        </View>
        {entry.expandable && expanded ? <MaterialCommunityIcons name="chevron-down" size={14} color={p.faint} /> : null}
      </Pressable>
      {expanded && entry.expandable ? (
        <View style={{ marginLeft: 28, paddingVertical: 5, paddingRight: 6 }}>
          <Text style={{ color: p.ink, fontFamily: fonts.bodySemi, fontSize: 13, lineHeight: 20 }}>{title}</Text>
          {entry.fullText ? (
            <Text style={{ color: p.muted, fontSize: 12, lineHeight: 19, fontFamily: fonts.mono }}>{entry.fullText}</Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});
