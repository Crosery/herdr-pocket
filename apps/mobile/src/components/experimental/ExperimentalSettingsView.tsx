import { type ComponentProps } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { horizontalPad } from "../../lib/layoutMetrics";
import { resolveStandaloneScrollBottomPad } from "../../lib/mobileNavClearance";
import { phoneGroups, SETTING_LABELS, type PhoneSetting, type SettingSummary } from "../../lib/phoneSettings";
import type { DefaultAgentMode } from "../../lib/store";
import { triggerCommitHaptic, useReducedMotionFlag } from "../../theme/pocketMotion";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space } from "../../theme/tokens";
import { PocketSegmented } from "../pocket";
import { SectionHeader } from "../ui";

const ICONS: Record<PhoneSetting, ComponentProps<typeof MaterialCommunityIcons>["name"]> = {
  hosts: "laptop", pair: "qrcode-scan", diagnostics: "pulse",
  appearance: "palette-outline", alerts: "bell-outline", voice: "microphone-outline",
  terminal: "console", chat: "message-text-outline", browser: "web", assistant: "account-group-outline",
  labs: "flask-outline", support: "lifebuoy", about: "information-outline",
};

export function ExperimentalSettingsView({ mode, onMode, values, onOpen, onBack, embeddedTitles, onReplayAssistantOnboarding, bottomPad, viewportBottomInset }: {
  mode: DefaultAgentMode;
  onMode: (mode: DefaultAgentMode) => void;
  values: SettingSummary;
  onOpen: (id: PhoneSetting) => void;
  onBack?: () => void;
  embeddedTitles?: readonly string[];
  onReplayAssistantOnboarding?: () => void;
  bottomPad?: number;
  viewportBottomInset?: number;
}) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const reduced = useReducedMotionFlag();
  const padLeft = horizontalPad(space.lg, insets.left);
  const padRight = horizontalPad(space.lg, insets.right);
  const effectiveBottomPad =
    typeof bottomPad === "number" && Number.isFinite(bottomPad) && bottomPad >= 0
      ? bottomPad
      : resolveStandaloneScrollBottomPad(insets.bottom);
  const effectiveViewportInset =
    typeof viewportBottomInset === "number" && Number.isFinite(viewportBottomInset) && viewportBottomInset >= 0
      ? viewportBottomInset
      : 0;
  return (
    <View style={{ flex: 1, minHeight: 0, overflow: "hidden", paddingTop: insets.top }}>
      <View style={[styles.header, { paddingHorizontal: Math.max(padLeft, padRight) }]}>
        {onBack ? (
          <Pressable
            accessibilityRole="button" accessibilityLabel="返回" testID="phone-settings-back"
            onPress={onBack} style={({ pressed }) => [styles.back, { backgroundColor: pressed ? p.surface2 : "transparent" }]}
          >
            <MaterialCommunityIcons name="chevron-left" size={28} color={p.ink} />
          </Pressable>
        ) : <View style={styles.back} />}
        <Text accessibilityRole="header" style={[styles.title, { color: p.ink }]}>设置</Text>
        <View style={styles.back} />
      </View>
      <ScrollView
        testID="experimental-settings-screen"
        keyboardShouldPersistTaps="handled"
        style={{ flex: 1, minHeight: 0, marginBottom: effectiveViewportInset }}
        scrollIndicatorInsets={{ bottom: effectiveBottomPad }}
        contentContainerStyle={{ paddingLeft: padLeft, paddingRight: padRight, paddingTop: space.xs, paddingBottom: effectiveBottomPad }}
      >
        <View testID="phone-settings-default" style={[styles.hero, { backgroundColor: p.surface, borderColor: p.accentBorder }]}>
          <View style={styles.heroRow}>
            <MaterialCommunityIcons name={mode === "chat" ? "message-text-outline" : "console"} size={21} color={p.accentText} />
            <Text style={[styles.label, { color: p.ink, fontFamily: fonts.bodyBold }]}>默认会话视图</Text>
            <Text style={[styles.value, { color: p.accentText }]}>{mode === "chat" ? "对话" : "终端"}</Text>
          </View>
          <PocketSegmented
            value={mode}
            segments={[
              { value: "chat", label: onBack ? "对话 UI" : "对话视图" },
              { value: "terminal", label: onBack ? "终端 TUI" : "终端视图" },
            ]}
            onChange={next => {
              if (next === mode) return;
              triggerCommitHaptic(reduced);
              onMode(next);
            }}
          />
        </View>
        {phoneGroups(values).map((group, groupIndex) => (
          <View key={group.title} testID={`phone-group-${groupIndex}`}>
            <SectionHeader compact title={embeddedTitles?.[groupIndex] ?? group.title} />
            <View style={[styles.group, { backgroundColor: p.surface, borderColor: p.divider }]}>
              {group.rows.map((id, index) => (
                <Pressable
                  key={id} accessibilityRole={id === "support" ? "link" : "button"}
                  accessibilityLabel={SETTING_LABELS[id]} accessibilityValue={{ text: values[id] }}
                  testID={`phone-setting-${id}`}
                  onPress={() => onOpen(id)}
                  style={({ pressed }) => [styles.row, { backgroundColor: pressed ? p.surface3 : "transparent" }]}
                >
                  <View style={styles.icon}><MaterialCommunityIcons name={ICONS[id]} size={21} color={p.accentText} /></View>
                  <View style={[styles.line, { borderColor: p.divider, borderTopWidth: index ? StyleSheet.hairlineWidth : 0 }]}>
                    <Text numberOfLines={1} style={[styles.label, { color: p.ink }]}>{SETTING_LABELS[id]}</Text>
                    {values[id] ? <Text numberOfLines={1} style={[styles.value, { color: p.muted }]}>{values[id]}</Text> : null}
                    <MaterialCommunityIcons name={id === "support" ? "arrow-top-right" : "chevron-right"} size={18} color={p.faint} />
                  </View>
                </Pressable>
              ))}
              {onReplayAssistantOnboarding && group.rows.includes("assistant") ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="助理使用引导"
                  testID="phone-setting-assistant-onboarding"
                  onPress={onReplayAssistantOnboarding}
                  style={({ pressed }) => [styles.row, { backgroundColor: pressed ? p.surface3 : "transparent" }]}
                >
                  <View style={styles.icon}><MaterialCommunityIcons name="auto-fix" size={21} color={p.accentText} /></View>
                  <View style={[styles.line, { borderColor: p.divider, borderTopWidth: StyleSheet.hairlineWidth }]}>
                    <Text numberOfLines={1} style={[styles.label, { color: p.ink }]}>助理使用引导</Text>
                    <Text numberOfLines={1} style={[styles.value, { color: p.muted }]}>重新查看</Text>
                    <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />
                  </View>
                </Pressable>
              ) : null}
            </View>
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center", minHeight: 52 },
  back: { height: 44, width: 44, alignItems: "center", justifyContent: "center", borderRadius: radius.md },
  title: { flex: 1, textAlign: "center", fontFamily: fonts.bodyBold, fontSize: 18 },
  hero: { paddingHorizontal: space.md, paddingVertical: space.sm, gap: space.sm, borderRadius: radius.card, borderWidth: StyleSheet.hairlineWidth },
  heroRow: { flexDirection: "row", alignItems: "center", gap: space.sm },
  group: { borderRadius: radius.card, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  row: { flexDirection: "row", alignItems: "center", paddingLeft: space.lg, gap: space.md },
  icon: { width: 24, alignItems: "center" },
  line: { flex: 1, minHeight: 48, flexDirection: "row", alignItems: "center", gap: space.xs, paddingVertical: space.sm, paddingRight: space.md },
  label: { flex: 1, minWidth: 0, fontFamily: fonts.bodySemi, fontSize: 15 },
  value: { maxWidth: "44%", flexShrink: 1, textAlign: "right", fontFamily: fonts.body, fontSize: 13 },
});
