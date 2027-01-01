import { memo, useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { WorkspaceState } from "@herdr-pocket/protocol";
import { useAssistant } from "../lib/assistant";
import { useLive, useSettings } from "../lib/store";
import {
  activityOwner, buildTaskFromWorkEntry, isWorkEntryImported, mobilePhoneActivity, phoneAgentAvailable,
  type ActivityContext, type PhoneActivityEntry,
} from "../lib/mobilePhoneActivity";
import { currentActivityContext, sessionActivity } from "../lib/mobilePhoneSessionActivity";
import { formatJournalDateSpine } from "../lib/mobilePhoneSkins";
import { PhoneFeedActions, PhoneFeedSources, usePhoneSubscriptions } from "./MobilePhoneFeed";
import { fonts } from "../theme/tokens";
import type { MobilePhoneJournalTabProps } from "./mobilePhoneJournalContract";

const filters = [
  ["all", "全部"], ["work", "工作"], ["messages", "沟通"], ["mine", "我的操作"], ["subscriptions", "订阅"],
] as const;
type Filter = (typeof filters)[number][0];
const icons = {
  work: "laptop", messages: "message-outline", mine: "account-outline", subscriptions: "rss",
} as const;
const empty = {
  all: "还没有新的动态", work: "还没有工作进展", messages: "还没有沟通记录",
  mine: "本次连接中还没有切换项目或查看会话", subscriptions: "暂无订阅内容",
};
const pageSize = 24;
const noAgents = {};
const noDevices = {};
const savedActivityScrollByKey = new Map<string, number>();
const savedActivityFilterByKey = new Map<string, Filter>();
let lastActivityScrollOwner: string | null = null;

export function resetMobileActivityScrollForTest() {
  savedActivityScrollByKey.clear();
  savedActivityFilterByKey.clear();
  lastActivityScrollOwner = null;
}

function clock(ts: number) {
  const date = new Date(ts);
  return String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0");
}

// Read only the board already available to this viewer. Opening the phone
// must not opt the viewer into automatic workspace or message downloads.
function useSavedBoard(owner: string | null) {
  const [board, setBoard] = useState<{ owner: string; entries: WorkspaceState["entries"] }>();
  useEffect(() => {
    if (!owner) return;
    let alive = true;
    let unsubscribe: (() => void) | undefined;
    void import("../lib/assistantWorkspace").then(({ useAssistantWorkspace }) => {
      if (!alive) return;
      const update = () => {
        if (!alive || activityOwner(currentActivityContext()) !== owner) return;
        const { demoMode, entries } = useAssistantWorkspace.getState();
        setBoard(demoMode ? undefined : { owner, entries });
      };
      unsubscribe = useAssistantWorkspace.subscribe(update);
      update();
    }).catch(() => { /* Other verified sources still work without a local board. */ });
    return () => { alive = false; unsubscribe?.(); };
  }, [owner]);
  return board?.owner === owner ? board?.entries : undefined;
}

export const MobilePhoneActivityPane = memo(function MobilePhoneActivityPane(props: MobilePhoneJournalTabProps) {
  const { skin, assistantId, assistantName, authorized, generationUid, onRegisterBackHandler } = props;
  const main = assistantId === "main";
  const server = useSettings(s => s.server);
  const deviceId = useSettings(s => s.deviceId);
  const self = useLive(s => s.self);
  const link = useLive(s => s.link);
  const hasSnapshot = useLive(s => s.hasSnapshot);
  const sameAccount = server === props.server && deviceId === props.deviceId;
  const authorizedHere = !!authorized && sameAccount && (main || !!generationUid);
  const readWork = main && authorizedHere;
  const agents = useLive(s => readWork ? s.agents : noAgents);
  const devices = useLive(s => readWork ? s.devices : noDevices);
  const context = useMemo<ActivityContext>(() => ({
    server, deviceId, self, link, hasSnapshot, agents, devices,
  }), [server, deviceId, self, link, hasSnapshot, agents, devices]);
  const owner = authorizedHere ? activityOwner(context) : null;
  const workspace = useSavedBoard(main ? owner : null);
  const items = useAssistant(s => main && owner ? s.items : undefined);
  const feed = usePhoneSubscriptions(main ? owner : null, workspace);
  const rows = useMemo(() => mobilePhoneActivity({
    context, assistantId, assistantName, generationUid, authorized: !!owner, items, workspace, subscriptions: feed.stories,
    ...(main && owner ? sessionActivity(context) : {}),
    teamRooms: props.teamRooms, teamMessagesByRoom: props.teamMessagesByRoom,
    remoteSocialThreads: props.remoteSocialThreads, remoteAccounts: props.remoteAccounts,
    recentActivity: props.recentActivity, partnerThreads: props.partnerThreads,
  }), [context, assistantId, assistantName, generationUid, owner, items, workspace, main, feed.stories,
    props.teamRooms, props.teamMessagesByRoom, props.remoteSocialThreads, props.remoteAccounts,
    props.recentActivity, props.partnerThreads]);
  if (lastActivityScrollOwner !== owner) {
    savedActivityScrollByKey.clear();
    savedActivityFilterByKey.clear();
    lastActivityScrollOwner = owner;
  }
  const filterOwnerKey = owner ? JSON.stringify([owner, assistantId, generationUid ?? ""]) : null;
  const [filter, setFilterState] = useState<Filter>(() => (filterOwnerKey ? savedActivityFilterByKey.get(filterOwnerKey) ?? "all" : "all"));
  const setFilter = (next: Filter) => {
    setFilterState(next);
    if (filterOwnerKey) savedActivityFilterByKey.set(filterOwnerKey, next);
  };
  const [expanded, setExpanded] = useState<string | null>(null);
  const [limit, setLimit] = useState(pageSize);
  const [error, setError] = useState<string | null>(null);
  const [taskFeedback, setTaskFeedback] = useState<string | null>(null);
  const [savingTaskId, setSavingTaskId] = useState<string | null>(null);
  const [savedTaskRowIds, setSavedTaskRowIds] = useState<ReadonlySet<string>>(() => new Set());
  const scrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const epoch = useRef(0);
  const scrollKey = owner ? JSON.stringify([owner, assistantId, generationUid ?? "", filter]) : null;
  useEffect(() => () => { epoch.current += 1; }, [owner, assistantId, generationUid]);
  useEffect(() => {
    if (!scrollKey) return;
    const savedY = savedActivityScrollByKey.get(scrollKey);
    if (typeof savedY === "number" && savedY > 0) {
      scrollRef.current?.scrollTo?.({ y: savedY, animated: false });
    }
  }, [scrollKey]);
  const opening = useRef(false);
  useEffect(() => {
    if (!expanded || !onRegisterBackHandler) return;
    onRegisterBackHandler(() => {
      setExpanded(null);
      setError(null);
      if (scrollKey) {
        const savedY = savedActivityScrollByKey.get(scrollKey);
        if (typeof savedY === "number" && savedY > 0) scrollRef.current?.scrollTo?.({ y: savedY, animated: false });
      }
      return true;
    });
    return () => onRegisterBackHandler?.(null);
  }, [expanded, onRegisterBackHandler, scrollKey]);
  const filtered = filter === "all" ? rows : rows.filter(r => r.category === filter);
  const visible = filtered.slice(0, limit);
  const saveWorkTask = async (row: PhoneActivityEntry) => {
    if (!main || !owner || savingTaskId || isWorkEntryImported(row, workspace) || savedTaskRowIds.has(row.id)) return;
    if (activityOwner(currentActivityContext()) !== owner) { setError("当前来源不可用"); return; }
    const token = epoch.current;
    setSavingTaskId(row.id);
    setTaskFeedback(null);
    setError(null);
    try {
      const [{ updateWorkspaceItem, useAssistantWorkspace }, { formatDateKey }] = await Promise.all([
        import("../lib/assistantWorkspace"),
        import("../lib/mobileCalendar"),
      ]);
      if (token !== epoch.current || activityOwner(currentActivityContext()) !== owner) return;
      const now = Date.now();
      const task = buildTaskFromWorkEntry(row, formatDateKey(now), now);
      await updateWorkspaceItem(task.id, { kind: "task", value: task }, { strict: true, expectedBase: 0 });
      if (token !== epoch.current || activityOwner(currentActivityContext()) !== owner) return;
      const confirmed = isWorkEntryImported(row, useAssistantWorkspace.getState().entries);
      if (!confirmed) throw Error("未确认任务写入");
      setSavedTaskRowIds(prev => { const next = new Set(prev); next.add(row.id); return next; });
      setTaskFeedback("已加入日历任务");
    } catch {
      if (token === epoch.current) setTaskFeedback("未确认任务写入，请先核对日历");
    } finally {
      if (token === epoch.current) setSavingTaskId(null);
    }
  };
  const open = async (row: PhoneActivityEntry) => {
    const target = row.target;
    if (!target || !owner || opening.current) return;
    if (activityOwner(currentActivityContext()) !== owner) { setError("当前来源不可用"); return; }
    if (target.kind === "team") { props.onOpenTeamRoom?.(target.id); return; }
    if (target.kind === "thread") { props.onOpenThread?.(target.id); return; }
    const token = epoch.current;
    const available = () => token === epoch.current && phoneAgentAvailable(currentActivityContext(), target);
    opening.current = true;
    let opened = false;
    try {
      if (available() && props.onOpenAgent) opened = await props.onOpenAgent(target.id, available);
    } catch { /* The original session may have disappeared. */ }
    finally { opening.current = false; }
    if (!opened && token === epoch.current) setError("原会话已变更或不可用");
  };

  return (
    <View testID="phone-activity" style={{ flex: 1, backgroundColor: skin.screen }}>
      {main && (rows.length > 0 || filter !== "all") ? <View style={[styles.filters, { borderColor: skin.line }]}>
        {filters.map(([id, label]) => (
          <Pressable key={id} testID={"phone-activity-filter-" + id} accessibilityRole="button"
            accessibilityState={{ selected: filter === id }}
            onPress={() => { setFilter(id); setExpanded(null); setLimit(pageSize); setError(null); }}
            style={[styles.filter, { backgroundColor: filter === id ? skin.onlineSoft : skin.screen }]}>
            <Text style={[styles.tabText, { color: filter === id ? skin.online : skin.muted }]}>{label}</Text>
          </Pressable>
        ))}
      </View> : null}
      {error && owner ? <Text accessibilityRole="alert" style={[styles.hint, { color: skin.ink }]}>{error}</Text> : null}
      {taskFeedback && owner ? (
        <Text accessibilityLiveRegion="polite" style={[styles.notice, { color: skin.muted }]}>{taskFeedback}</Text>
      ) : null}
      {feed.feedback && (filter === "subscriptions" || expanded?.startsWith("article:")) ? (
        <Text accessibilityLiveRegion="polite" style={[styles.notice, { color: skin.muted }]}>{feed.feedback}</Text>
      ) : null}
      <ScrollView
        ref={scrollRef}
        key={filter}
        style={{ flex: 1 }}
        contentContainerStyle={styles.content}
        scrollEventThrottle={16}
        onScroll={(e) => {
          if (scrollKey) savedActivityScrollByKey.set(scrollKey, e.nativeEvent?.contentOffset?.y ?? 0);
        }}
      >
        {main && owner && filter === "subscriptions" ? <PhoneFeedSources feed={feed} skin={skin} /> : null}
        {!owner || (!visible.length && filter !== "subscriptions") ? (
          <View style={{ alignItems: "center" }}>
            <Text style={[styles.hint, { color: skin.muted }]}>
              {!owner ? "连接并确认当前助理的权限后可查看动态" : main ? empty[filter] : empty.messages}
            </Text>
            {owner && main && filter !== "all" && rows.length > 0 ? (
              <Pressable accessibilityRole="button" testID="phone-activity-reset-filter" onPress={() => setFilter("all")} style={{ paddingHorizontal: 12, paddingVertical: 6 }}>
                <Text style={[styles.tabText, { color: skin.online }]}>查看全部动态</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
        {visible.map((row, index) => {
          const day = formatJournalDateSpine(row.at);
          const prev = visible[index - 1];
          const show = expanded === row.id;
          const isAgent = row.target?.kind === "agent";
          const canOpen = row.target && (isAgent ? props.onOpenAgent :
            row.target.kind === "thread" ? props.onOpenThread : props.onOpenTeamRoom);
          return (
            <View key={row.id}>
              {!prev || formatJournalDateSpine(prev.at) !== day ? (
                <Text style={[styles.date, { color: skin.muted }]}>{day}</Text>
              ) : null}
              <View style={[styles.row, { borderBottomColor: skin.line }]}>
                <Pressable accessibilityRole="button" accessibilityState={{ expanded: show }}
                  testID={"phone-activity-row-" + index}
                  style={({ pressed }) => [styles.body, { backgroundColor: pressed ? skin.surfaceSoft : skin.screen }]}
                  onPress={() => { setExpanded(show ? null : row.id); setError(null); }}>
                  <MaterialCommunityIcons name={icons[row.category]} color={skin.online} size={17} />
                  <View style={styles.copy}>
                    <View style={styles.titleLine}>
                      <Text style={[styles.title, { color: skin.ink }]} numberOfLines={show ? undefined : 1}>{row.title}</Text>
                      <Text style={[styles.time, { color: skin.muted }]}>{clock(row.at)}</Text>
                    </View>
                    <Text numberOfLines={show ? undefined : 2} style={[styles.source, { color: skin.muted }]}>
                      <Text style={{ color: skin.online }}>{row.status}</Text>{row.source ? " · " + row.source : ""}
                    </Text>
                    {row.detail || row.fullText ? (
                      <Text selectable={show} numberOfLines={show ? undefined : 2}
                        style={[styles.detail, { color: skin.ink }]}>
                        {show ? (row.fullText || row.detail) : row.detail}
                      </Text>
                    ) : null}
                  </View>
                </Pressable>
                {show && row.story ? <PhoneFeedActions item={row.story} skin={skin} feed={feed} /> : null}
                {show && main && owner && !row.story && row.category === "work" ? (() => {
                  const saved = isWorkEntryImported(row, workspace) || savedTaskRowIds.has(row.id);
                  return (
                    <Pressable
                      accessibilityRole="button"
                      testID="phone-activity-to-task"
                      disabled={savingTaskId === row.id || saved}
                      onPress={() => saveWorkTask(row)}
                      style={styles.sourceLink}
                    >
                      <Text style={[styles.tabText, { color: saved ? skin.muted : skin.online }]}>
                        {saved ? "已转任务" : savingTaskId === row.id ? "正在保存" : "转为任务"}
                      </Text>
                    </Pressable>
                  );
                })() : null}
                {show && canOpen ? (
                  <Pressable accessibilityRole="button" testID="phone-activity-open-source"
                    onPress={() => open(row)} style={styles.sourceLink}>
                    <Text style={[styles.tabText, { color: skin.online }]}>{isAgent ? "打开原会话" : "查看消息"}</Text>
                    <MaterialCommunityIcons name="chevron-right" color={skin.online} size={16} />
                  </Pressable>
                ) : null}
              </View>
            </View>
          );
        })}
        {visible.length < filtered.length ? (
          <Pressable accessibilityRole="button" onPress={() => setLimit(n => n + pageSize)} style={styles.more}>
            <Text style={[styles.tabText, { color: skin.online }]}>查看更多</Text>
          </Pressable>
        ) : null}
      </ScrollView>
    </View>
  );
});

const styles = StyleSheet.create({
  filters: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-around", padding: 6, borderBottomWidth: StyleSheet.hairlineWidth },
  filter: { minHeight: 36, paddingHorizontal: 7, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  tabText: { fontFamily: fonts.bodySemi, fontSize: 12.5 },
  notice: { fontSize: 12, paddingHorizontal: 12, paddingTop: 6 },
  hint: { marginHorizontal: 12, marginVertical: 18, textAlign: "center", fontSize: 12.5 },
  content: { paddingHorizontal: 13, paddingBottom: 18 },
  date: { paddingTop: 14, paddingBottom: 2, fontFamily: fonts.bodySemi, fontSize: 11.5 },
  row: { borderBottomWidth: StyleSheet.hairlineWidth },
  body: { flexDirection: "row", alignItems: "flex-start", gap: 9, paddingVertical: 11 },
  copy: { flex: 1, minWidth: 0, gap: 3 },
  titleLine: { flexDirection: "row", gap: 6, alignItems: "center" },
  title: { flex: 1, fontFamily: fonts.bodyBold, fontSize: 13.5 },
  time: { fontSize: 11.5 },
  source: { fontSize: 11.5, lineHeight: 17 },
  detail: { fontSize: 13, lineHeight: 19 },
  sourceLink: { alignSelf: "flex-start", marginLeft: 26, minHeight: 38, flexDirection: "row", alignItems: "center" },
  more: { minHeight: 44, justifyContent: "center", alignItems: "center" },
});
