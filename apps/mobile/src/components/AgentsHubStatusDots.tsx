import { StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import type { AgentStatus } from "@herdr-pocket/protocol";
import { usePalette } from "../theme/theme";
import { fonts, radius, statusColors } from "../theme/tokens";

/** Tiny status counts for a space/host header: only non-zero counts, monochrome + amber/indigo accents (zero green). */
export function StatusDots({ counts }: { counts: Record<AgentStatus, number> }) {
  const p = usePalette();
  const shown = (["blocked", "working", "done"] as const).filter((s) => counts[s] > 0);
  if (!shown.length) return null;
  return (
    <View style={{ flexDirection: "row", gap: 4 }}>
      {shown.map((s) => {
        const c = statusColors(s, p);
        const dot = s === "blocked" ? p.almaDotBlocked : s === "working" ? p.almaDotWorking : p.accentText;
        const textColor = s === "done" ? p.accentText : s === "working" ? p.almaWorkingText : c.fg;
        return (
          <View
            key={s}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              backgroundColor: p.surface2,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
              borderRadius: radius.pill,
              paddingHorizontal: 6,
              paddingVertical: 1,
            }}
          >
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: dot }} />
            <Text style={{ color: textColor, fontFamily: fonts.monoBold, fontSize: 11 }}>{counts[s]}</Text>
          </View>
        );
      })}
    </View>
  );
}

export function countsLine(c: Record<AgentStatus, number>): string {
  return [c.blocked ? `${c.blocked} 个需要你` : null, c.working ? `${c.working} 个工作中` : null, c.done ? `${c.done} 个已完成` : null]
    .filter(Boolean)
    .join("，");
}
