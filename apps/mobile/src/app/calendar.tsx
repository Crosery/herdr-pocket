import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FlashList } from "@shopify/flash-list";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { MobileCalendarTab } from "../components/MobileCalendarTab";
import { reviewSchedule } from "../components/experimental/useSessionInbox";
import { PocketButton, PocketSheet } from "../components/pocket";
import { RemindersSheet } from "../components/reminders";
import { PageBackground, PocketToast } from "../components/ui";
import { loadAssistant, useAssistant } from "../lib/assistant";
import { horizontalPad } from "../lib/layoutMetrics";
import { loadMobileNeedsYou, useMobileBotCollaboration } from "../lib/mobileBotCollaborationClient";
import { resolveAssistantDisplayName } from "../lib/mobileCompanion";
import { pendingSchedule, sessionPreview } from "../lib/sessionAttention";
import { allAgents, useLive, useSettings } from "../lib/store";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";

/** Daily tasks live on their own stack screen; leaving it returns to the invoking tab. */
export default function CalendarScreen() {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const agents = useLive(s => s.agents);
  const devices = useLive(s => s.devices);
  const byKey = useMemo(() => new Map(allAgents(agents).map(a => [a.key, a])), [agents]);
  const name = useSettings(s => resolveAssistantDisplayName(s.assistantCustomName));
  const reminders = useAssistant(s => s.reminders);
  const timeline = useAssistant(s => s.items);
  const inbox = useMobileBotCollaboration(s => s.needsYou);
  const pending = useMemo(() => inbox?.items.filter(item => pendingSchedule(item, timeline)) ?? [], [inbox, timeline]);
  const [sheet, setSheet] = useState<"reminders" | "pending" | null>(null);
  const [refreshing, setRefreshing] = useState(true);
  const [toast, setToast] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);

  const refresh = useCallback(() => {
    void Promise.all([loadAssistant(), loadMobileNeedsYou()])
      .catch(() => setToast("刷新失败，请检查连接"))
      .finally(() => { setNow(Date.now()); setRefreshing(false); });
  }, []);

  useEffect(() => {
    refresh();
    // The calendar displays relative minute labels and rolls over at local midnight.
    const minute = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(minute);
  }, [refresh]);

  return (
    <PageBackground>
      {pending.length ? (
        <Pressable
          onPress={() => setSheet("pending")} accessibilityRole="button" accessibilityLabel={`查看 ${pending.length} 条日程结果`}
          style={{ marginHorizontal: space.lg, padding: space.md, backgroundColor: p.accentContainer, borderRadius: radius.md, flexDirection: "row", alignItems: "center", gap: 8 }}
        >
          <MaterialCommunityIcons name="calendar-alert" size={20} color={p.accentText} />
          <Text style={{ flex: 1, color: p.accentText, fontFamily: fonts.bodySemi }}>日程待查看 · {pending.length}</Text>
          <MaterialCommunityIcons name="chevron-right" size={18} color={p.accentText} />
        </Pressable>
      ) : null}
      <MobileCalendarTab
        reminders={reminders} devices={devices} agentByKey={byKey} now={now}
        padLeft={horizontalPad(space.lg, insets.left)} padRight={horizontalPad(space.lg, insets.right)}
        bottomPad={insets.bottom + space.lg} refreshing={refreshing} onRefresh={() => { setRefreshing(true); refresh(); }}
        onOpenRemindersSheet={() => setSheet("reminders")} onError={setToast}
      />
      {sheet === "reminders" ? <RemindersSheet visible reminders={reminders} name={name} onDismiss={() => setSheet(null)} /> : null}
      {sheet === "pending" ? (
        <PocketSheet visible title="日程结果" scroll={false} onDismiss={() => { setSheet(null); setToast(null); }}>
          <View style={{ height: height * 0.55, paddingHorizontal: space.lg }}>
            {toast ? <Text accessibilityRole="alert" style={{ color: p.accentText }}>{toast}</Text> : null}
            <FlashList
              data={pending} keyExtractor={row => row.id}
              ListEmptyComponent={<Text style={{ color: p.muted }}>全部已查看</Text>}
              renderItem={({ item }) => (
                <View style={{ paddingVertical: space.md, gap: space.sm }}>
                  <Text style={{ color: p.ink, fontFamily: fonts.bodyBold }}>{sessionPreview(item.title)}</Text>
                  <Text style={{ color: p.muted }}>{sessionPreview(item.summary)}</Text>
                  <PocketButton variant="soft" onPress={() => { setToast(null); void reviewSchedule(item, setToast); }}>已查看</PocketButton>
                </View>
              )}
            />
          </View>
        </PocketSheet>
      ) : null}
      <PocketToast visible={!!toast && !sheet} message={toast} tone="error" onDismiss={() => setToast(null)} />
    </PageBackground>
  );
}
