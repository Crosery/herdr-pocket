import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Keyboard,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { Agent, AssistantAction, AssistantItem, Device, Reminder } from "@herdr-pocket/protocol";
import { BreathingDot, Card, HarnessAvatar, IconTile, PageBackground, PocketToast, SendPill, TypingDots } from "../../components/ui";
import { CuteIcon } from "../../components/icons";
import { XiaoyangMonoAvatar } from "../../components/Mascot";
import { openAgent } from "../../components/agents";
import { mdStyles } from "../../components/chat";
import { Md } from "../../components/md";
import { CallBar, CallScreen } from "../../components/CallScreen";
import { AgentLink, NoticeBubble, NoticeIcon, noticeLook } from "../../components/notice";
import { RemindersSheet } from "../../components/reminders";
import { PocketKeyboardAvoidingView } from "../../components/PocketKeyboardAvoidingView";
import { PocketButton, PocketDialog } from "../../components/pocket";
import { router, useFocusEffect, useIsFocused } from "expo-router";
import {
  cancelReminder,
  clearAssistant,
  decideAction,
  loadAssistant,
  sendToAssistant,
  setAssistantWatching,
  useAssistant,
} from "../../lib/assistant";
import {
  ASSISTANT_SEGMENTS,
  ROUTINE_QUICK_PROMPTS,
  computeAlmaWelcomeLayout,
  formatAlmaTimePeriod,
  formatAlmaTodayDate,
  nextAssistantDraftAfterSend,
  sortAlmaRoutines,
  summarizeTodayDigest,
  type AlmaTodayDigest,
  type AssistantSegment,
} from "../../lib/almaMobile";
import { dismissCallMessage, startCall, useVoice } from "../../lib/voice";
import { allAgents, findAgent, useLive, useSettings } from "../../lib/store";
import { agentSpace, agentTitle, dueTime, relTime } from "../../lib/format";
import { fixCjkEmphasis, hasList } from "../../lib/markdown";
import { computeComposerBarMetrics, computeV3TabBarMetrics, horizontalPad } from "../../lib/layoutMetrics";
import { isMockServer } from "../../lib/mock";
import { pingNow } from "../../lib/relay";
import { bumpKeyboardShowSeq, useKeyboardState } from "../../lib/useKeyboardState";
import { usePalette } from "../../theme/theme";
import { agentStatusLabel, fonts, radius, space } from "../../theme/tokens";

const NAME = "小羊";
const SUGGESTIONS = ["谁在等我？", "大家都在忙什么？", "最近谁跑完了，结果怎么样？", "10 分钟后提醒我看一下进度"];

function clock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export default function AssistantScreen() {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const items = useAssistant((s) => s.items);
  const busy = useAssistant((s) => s.busy);
  const busyLabel = useAssistant((s) => s.busyLabel);
  const ready = useAssistant((s) => s.ready);
  const voice = useAssistant((s) => s.voice);
  const loaded = useAssistant((s) => s.loaded);
  const error = useAssistant((s) => s.error);
  const reminders = useAssistant((s) => s.reminders);
  const link = useLive((s) => s.link);
  const devices = useLive((s) => s.devices);
  const agentsMap = useLive((s) => s.agents);
  const server = useSettings((s) => s.server);
  const mobileUiV3 = useSettings((s) => s.mobileUiV3);
  const call = useVoice((s) => s.status);
  const callMessage = useVoice((s) => s.message);

  const [segment, setSegment] = useState<AssistantSegment>("chat");
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const lastSentRef = useRef<{ text: string; at: number } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [showReminders, setShowReminders] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const list = useRef<FlatList<AssistantItem>>(null);
  const { keyboardOpen: screenKeyboardOpen } = useKeyboardState();
  const prevScreenKbOpen = useRef(screenKeyboardOpen);

  useEffect(() => {
    const opened = screenKeyboardOpen && !prevScreenKbOpen.current;
    prevScreenKbOpen.current = screenKeyboardOpen;
    if (!opened) return;
    const raf = requestAnimationFrame(() => {
      list.current?.scrollToOffset({ offset: 0, animated: false });
    });
    return () => cancelAnimationFrame(raf);
  }, [screenKeyboardOpen]);

  // Keep relative timestamps & reminder countdowns fresh while viewing Today / Routines.
  useEffect(() => {
    if (segment === "chat") return;
    const t = setInterval(() => setNow(Date.now()), 20_000);
    return () => clearInterval(t);
  }, [segment]);

  const inCall = call === "connecting" || call === "ready";
  // During a call the chat stays reachable: the call folds into a bar above the composer.
  const [callOpen, setCallOpen] = useState(true);
  const foldCall = useCallback(() => setCallOpen(false), []);

  // Load when the connection or server changes. A paused tab re-runs its effects when it comes back
  // into view; the ref (kept while paused) stops that from reloading for nothing.
  const loadedFor = useRef<string | null>(null);
  useEffect(() => {
    const key = `${link} ${server}`;
    if (loadedFor.current === key) return;
    loadedFor.current = key;
    if (link === "online" || isMockServer(server)) void loadAssistant();
  }, [link, server]);

  useFocusEffect(
    useCallback(() => {
      setAssistantWatching(true);
      setNow(Date.now());
      return () => {
        setAssistantWatching(false);
        Keyboard.dismiss();
      };
    }, []),
  );

  const allAgentList = useMemo(() => allAgents(agentsMap), [agentsMap]);
  const agentByKey = useMemo(() => {
    const m = new Map<string, Agent>();
    for (const a of allAgentList) m.set(a.key, a);
    return m;
  }, [allAgentList]);

  const digest = useMemo(
    () => summarizeTodayDigest({ agents: allAgentList, devices, items, reminders }),
    [allAgentList, devices, items, reminders],
  );
  const sortedRoutines = useMemo(() => sortAlmaRoutines(reminders), [reminders]);
  const data = useMemo(() => [...items].reverse(), [items]);

  /** Sends `raw`; true once the assistant has it (the composer then clears its text). */
  const send = useCallback(async (raw: string): Promise<boolean> => {
    const t = raw.trim();
    const tsNow = Date.now();
    if (!t || sendingRef.current) return false;
    if (lastSentRef.current && lastSentRef.current.text === t && tsNow - lastSentRef.current.at < 500) return false;
    sendingRef.current = true;
    lastSentRef.current = { text: t, at: tsNow };
    setSending(true);
    try {
      await sendToAssistant(t);
      list.current?.scrollToOffset({ offset: 0, animated: true });
      return true;
    } catch (e) {
      setToast((e as Error).message);
      return false;
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }, []);

  const sendFromComposer = useCallback(
    async (raw: string): Promise<boolean> => {
      const ok = await send(raw);
      if (ok) {
        setDraft((cur) => nextAssistantDraftAfterSend(cur, raw, true));
      }
      return ok;
    },
    [send],
  );

  const sendAndOpenChat = useCallback(
    (prompt: string) => {
      setSegment("chat");
      void send(prompt);
    },
    [send],
  );

  const onRefreshDigest = useCallback(() => {
    setRefreshing(true);
    setNow(Date.now());
    pingNow();
    void loadAssistant().finally(() => {
      setTimeout(() => setRefreshing(false), 500);
    });
  }, []);

  const renderItem = useCallback(({ item }: { item: AssistantItem }) => <Bubble item={item} onError={setToast} />, []);

  async function call_() {
    setCallOpen(true);
    const err = await startCall();
    if (err) setToast(err);
  }

  const online = link === "online" || isMockServer(server);
  const statusHint = inCall
    ? "通话中"
    : busy
      ? `${busyLabel && busyLabel !== "在想" ? busyLabel : "在想"}…`
      : !online
        ? "等待重连…"
        : loaded && !ready
          ? "未配置助理模型"
          : null;

  const padLeft = horizontalPad(space.lg, insets.left);
  const padRight = horizontalPad(space.lg, insets.right);
  const v3Bar = computeV3TabBarMetrics(insets.bottom);
  const scrollBottomPad = mobileUiV3 ? v3Bar.scrollBottomPadding : space.xxl;

  return (
    <PageBackground>
      {/* Alma centered monochrome Xiaoyang avatar header + sleek 3-segment switcher (对话 | 今日 | 例行) */}
      <View
        style={{
          flexShrink: 0,
          paddingTop: insets.top + space.sm,
          paddingLeft: padLeft,
          paddingRight: padRight,
          backgroundColor: p.pageTop,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: p.divider,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 54 }}>
          {/* Left balanced action */}
          <View style={{ width: 76, flexDirection: "row", alignItems: "center", justifyContent: "flex-start" }}>
            <IconTile
              icon="newChat"
              tone="plain"
              size={36}
              iconSize={18}
              onPress={() => setConfirmClear(true)}
              a11y="开始新对话"
            />
          </View>

          {/* Centered monochrome ink Xiaoyang circular emblem */}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${NAME}，${statusHint ?? "在线"}，点按回到对话`}
            onPress={() => setSegment("chat")}
            style={({ pressed }) => ({
              alignItems: "center",
              justifyContent: "center",
              transform: [{ scale: pressed ? 0.96 : 1 }],
            })}
          >
            <View style={{ position: "relative" }}>
              <XiaoyangMonoAvatar size={50} active={busy || inCall} />
              <View
                style={{
                  position: "absolute",
                  right: 0,
                  bottom: 0,
                  width: 13,
                  height: 13,
                  borderRadius: 7,
                  backgroundColor: p.pageTop,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <BreathingDot
                  color={busy || inCall ? p.almaDotWorking : online ? p.almaDotDone : p.faint}
                  active={busy || inCall}
                  size={8}
                />
              </View>
            </View>
            {statusHint ? (
              <Text numberOfLines={1} style={{ marginTop: 3, fontSize: 11, fontFamily: fonts.bodySemi, color: p.muted }}>
                {statusHint}
              </Text>
            ) : null}
          </Pressable>

          {/* Right balanced actions */}
          <View style={{ width: 76, flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 6 }}>
            <View>
              <IconTile
                icon="bell"
                tone="plain"
                size={36}
                iconSize={18}
                onPress={() => setShowReminders(true)}
                a11y={`提醒，${reminders.length} 个`}
              />
              {reminders.length ? (
                <View
                  pointerEvents="none"
                  style={{
                    position: "absolute",
                    right: 2,
                    top: 2,
                    minWidth: 16,
                    height: 16,
                    borderRadius: 8,
                    backgroundColor: p.primary,
                    alignItems: "center",
                    justifyContent: "center",
                    paddingHorizontal: 3,
                  }}
                >
                  <Text style={{ color: p.onPrimary, fontSize: 10, fontFamily: fonts.monoBold }}>{reminders.length}</Text>
                </View>
              ) : null}
            </View>
          </View>
        </View>

        {/* Sleek Alma 3-segment switcher: 对话 | 今日 | 例行 */}
        <View
          accessibilityRole="tablist"
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 24,
            marginTop: space.xs,
          }}
        >
          {ASSISTANT_SEGMENTS.map((tab) => {
            const selected = segment === tab.key;
            const showNeedsDot = tab.key === "today" && digest.counts.needsYou > 0;
            const routineCount = tab.key === "routines" && reminders.length > 0 ? reminders.length : 0;
            return (
              <Pressable
                key={tab.key}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                accessibilityLabel={tab.a11y}
                onPress={() => {
                  Keyboard.dismiss();
                  setSegment(tab.key);
                }}
                hitSlop={{ top: 6, bottom: 4, left: 10, right: 10 }}
                style={{
                  alignItems: "center",
                  paddingHorizontal: 6,
                  paddingTop: 6,
                  paddingBottom: 9,
                  position: "relative",
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                  <Text
                    style={{
                      fontFamily: selected ? fonts.bodyBold : fonts.bodySemi,
                      fontSize: 14,
                      color: selected ? p.ink : p.muted,
                    }}
                  >
                    {tab.label}
                  </Text>
                  {showNeedsDot ? (
                    <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: p.almaDotBlocked }} />
                  ) : null}
                  {routineCount > 0 ? (
                    <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: selected ? p.ink : p.faint }}>
                      {routineCount}
                    </Text>
                  ) : null}
                </View>
                {selected ? (
                  <View
                    style={{
                      position: "absolute",
                      left: 2,
                      right: 2,
                      bottom: 0,
                      height: 2,
                      borderRadius: 1,
                      backgroundColor: p.primary,
                    }}
                  />
                ) : null}
              </Pressable>
            );
          })}
        </View>
      </View>

      {error ? (
        <Card flat style={{ marginLeft: padLeft, marginRight: padRight, marginTop: space.sm, padding: space.md, backgroundColor: p.errorContainer }}>
          <Text style={{ color: p.error, fontSize: 13.5 }}>{error}</Text>
        </Card>
      ) : loaded && !ready && !isMockServer(server) ? (
        <Card flat style={{ marginLeft: padLeft, marginRight: padRight, marginTop: space.sm, padding: space.md, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider }}>
          <Text style={{ color: p.ink, fontSize: 13.5 }}>服务器上还没配置助理用的模型，配好后就能聊了。</Text>
        </Card>
      ) : null}

      {segment === "today" ? (
        <AlmaTodayView
          digest={digest}
          devices={devices}
          now={now}
          padLeft={padLeft}
          padRight={padRight}
          bottomPad={scrollBottomPad}
          refreshing={refreshing}
          onRefresh={onRefreshDigest}
          onJumpChat={() => setSegment("chat")}
          onOpenAgents={() => router.navigate("/agents")}
        />
      ) : segment === "routines" ? (
        <AlmaRoutinesView
          reminders={sortedRoutines}
          agentByKey={agentByKey}
          devices={devices}
          now={now}
          padLeft={padLeft}
          padRight={padRight}
          bottomPad={scrollBottomPad}
          refreshing={refreshing}
          onRefresh={onRefreshDigest}
          onOpenSheet={() => setShowReminders(true)}
          onQuickPrompt={sendAndOpenChat}
          onError={setToast}
        />
      ) : (
        <PocketKeyboardAvoidingView style={{ flex: 1 }}>
          {/* The welcome sits outside the inverted list: inverted lists flip their empty view differently per platform. */}
          {loaded && !data.length && !busy ? (
            <Welcome onPick={(s) => void send(s)} voice={voice || isMockServer(server)} />
          ) : (
            <FlatList
              ref={list}
              data={data}
              inverted
              keyExtractor={(it) => it.id}
              keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={{ paddingLeft: padLeft, paddingRight: padRight, paddingVertical: space.md, gap: space.md, flexGrow: 1 }}
              renderItem={renderItem}
              ListHeaderComponent={busy ? <Thinking label={busyLabel} /> : undefined}
            />
          )}

          {inCall && !callOpen ? <CallBar name={NAME} onExpand={() => setCallOpen(true)} /> : null}
          <Composer
            value={draft}
            onChangeText={setDraft}
            onSend={sendFromComposer}
            onCall={() => void call_()}
            sending={sending}
            voice={voice || isMockServer(server)}
            inCall={inCall}
          />
        </PocketKeyboardAvoidingView>
      )}

      {inCall && callOpen ? <CallScreen name={NAME} onMinimize={foldCall} /> : null}

      <PocketDialog
        visible={confirmClear}
        onDismiss={() => setConfirmClear(false)}
        title="开始新对话？"
        body="聊天记录会清空，提醒不受影响。"
        actions={[
          { label: "取消", onPress: () => setConfirmClear(false), tone: "ghost" },
          {
            label: "清空",
            onPress: async () => {
              setConfirmClear(false);
              try {
                await clearAssistant();
                setDraft("");
              } catch (e) {
                setToast((e as Error).message);
              }
            },
          },
        ]}
      />
      <RemindersSheet visible={showReminders} reminders={reminders} name={NAME} onDismiss={() => setShowReminders(false)} />

      <PocketToast
        visible={!!toast || !!callMessage}
        message={toast ?? callMessage}
        tone={!toast && (callMessage === "挂断了" || callMessage === "通话结束了") ? "hangup" : "error"}
        bottom={86}
        onDismiss={() => (toast ? setToast(null) : dismissCallMessage())}
      />
    </PageBackground>
  );
}

/**
 * Alma-style `今日` (Today) daily digest:
 * Date headline + concise summary counts + grouped hairline sections
 * (`需要你`, `进行中`, `今日完成`, `小羊动态`, collapsible quiet footer).
 */
function AlmaTodayView({
  digest,
  devices,
  now,
  padLeft,
  padRight,
  bottomPad,
  refreshing,
  onRefresh,
  onJumpChat,
  onOpenAgents,
}: {
  digest: AlmaTodayDigest;
  devices: Record<string, Device>;
  now: number;
  padLeft: number;
  padRight: number;
  bottomPad: number;
  refreshing: boolean;
  onRefresh: () => void;
  onJumpChat: () => void;
  onOpenAgents: () => void;
}) {
  const p = usePalette();
  const [quietOpen, setQuietOpen] = useState(false);
  const { dateLabel } = formatAlmaTodayDate(now);
  const hasAnything =
    digest.counts.needsYou > 0 ||
    digest.workingAgents.length > 0 ||
    digest.doneAgents.length > 0 ||
    digest.notices.length > 0 ||
    digest.quietAgents.length > 0;

  return (
    <ScrollView
      style={{ flex: 1 }}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} colors={[p.primary]} />}
      contentContainerStyle={{
        paddingLeft: padLeft,
        paddingRight: padRight,
        paddingTop: space.lg,
        paddingBottom: bottomPad,
        gap: space.lg,
      }}
    >
      {/* Calendar headline + summary counts */}
      <View style={{ gap: 4 }}>
        <Text style={{ fontFamily: fonts.bodyBold, fontSize: 26, lineHeight: 32, letterSpacing: -0.4, color: p.ink }}>
          {dateLabel}
        </Text>
        <Text style={{ fontFamily: fonts.body, fontSize: 13.5, color: p.muted }}>
          {digest.summaryLine}
        </Text>
      </View>

      {!hasAnything ? (
        <View
          style={{
            alignItems: "center",
            paddingVertical: space.xxl,
            paddingHorizontal: space.lg,
            gap: space.md,
            borderRadius: radius.md,
            backgroundColor: p.surface2,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: p.divider,
          }}
        >
          <XiaoyangMonoAvatar size={64} />
          <View style={{ alignItems: "center", gap: 4 }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 16, color: p.ink }}>今日暂无 Agent 动态</Text>
            <Text style={{ color: p.muted, fontSize: 13.5, textAlign: "center", lineHeight: 20 }}>
              连上电脑并启动 Agent 后，需要审批、正在推进和刚完成的任务都会汇总在这里。
            </Text>
          </View>
          <View style={{ flexDirection: "row", gap: space.sm }}>
            <PocketButton size="sm" variant="primary" onPress={onOpenAgents}>
              查看 Agents
            </PocketButton>
            <PocketButton size="sm" variant="ghost" onPress={onJumpChat}>
              问问{NAME}
            </PocketButton>
          </View>
        </View>
      ) : (
        <>
          {/* Section 1: Needs You (pending actions + blocked agents) */}
          {digest.counts.needsYou > 0 ? (
            <View style={{ gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 7, paddingHorizontal: 2 }}>
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>需要你</Text>
                <View
                  style={{
                    minWidth: 20,
                    height: 20,
                    borderRadius: 10,
                    paddingHorizontal: 6,
                    backgroundColor: p.almaDotBlocked,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ fontFamily: fonts.monoBold, fontSize: 11, color: "#FFFFFF" }}>
                    {digest.counts.needsYou}
                  </Text>
                </View>
              </View>
              <View
                style={{
                  backgroundColor: p.surface,
                  borderRadius: radius.md,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: p.divider,
                  overflow: "hidden",
                }}
              >
                {digest.pendingActions.map((item, idx) => (
                  <Pressable
                    key={item.id}
                    accessibilityRole="button"
                    onPress={onJumpChat}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 11,
                      paddingHorizontal: 13,
                      paddingVertical: 12,
                      borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                      borderTopColor: p.divider,
                      backgroundColor: pressed ? p.surface2 : "transparent",
                    })}
                  >
                    <View
                      style={{
                        width: 34,
                        height: 34,
                        borderRadius: 17,
                        backgroundColor: p.surface2,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: p.divider,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <MaterialCommunityIcons name="hand-back-right-outline" size={17} color={p.almaDotBlocked} />
                    </View>
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink }}>
                        {item.action?.summary || "等待确认的操作"}
                      </Text>
                      <Text numberOfLines={1} style={{ fontSize: 12.5, color: p.muted }}>
                        {item.action?.deviceName ? `${item.action.deviceName} · ` : ""}点按回对话确认执行
                      </Text>
                    </View>
                    <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: 4 }}>
                      <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.almaBlockedText }}>去确认</Text>
                      <MaterialCommunityIcons name="chevron-right" size={16} color={p.faint} />
                    </View>
                  </Pressable>
                ))}
                {digest.blockedAgents.map((agent, idx) => {
                  const rowIdx = idx + digest.pendingActions.length;
                  const meta = [agentSpace(agent), devices[agent.deviceId]?.name].filter(Boolean).join(" · ");
                  return (
                    <Pressable
                      key={agent.key}
                      accessibilityRole="button"
                      onPress={() => openAgent(agent.key)}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 11,
                        paddingHorizontal: 13,
                        paddingVertical: 12,
                        borderTopWidth: rowIdx === 0 ? 0 : StyleSheet.hairlineWidth,
                        borderTopColor: p.divider,
                        backgroundColor: pressed ? p.surface2 : "transparent",
                      })}
                    >
                      <HarnessAvatar harness={agent.harness} isShell={agent.isShell} size={34} />
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink }}>
                          {agentTitle(agent)}
                        </Text>
                        <Text numberOfLines={1} style={{ fontSize: 12.5, color: p.muted }}>
                          {meta || agent.harness}
                        </Text>
                      </View>
                      <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: 5 }}>
                        <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: p.almaDotBlocked }} />
                        <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.almaBlockedText }}>等你处理</Text>
                        <MaterialCommunityIcons name="chevron-right" size={16} color={p.faint} />
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {/* Section 2: Working */}
          {digest.workingAgents.length > 0 ? (
            <View style={{ gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 2 }}>
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>进行中</Text>
                <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: p.faint }}>{digest.workingAgents.length}</Text>
              </View>
              <View
                style={{
                  backgroundColor: p.surface,
                  borderRadius: radius.md,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: p.divider,
                  overflow: "hidden",
                }}
              >
                {digest.workingAgents.map((agent, idx) => {
                  const meta = [agentSpace(agent), devices[agent.deviceId]?.name].filter(Boolean).join(" · ");
                  return (
                    <Pressable
                      key={agent.key}
                      accessibilityRole="button"
                      onPress={() => openAgent(agent.key)}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 11,
                        paddingHorizontal: 13,
                        paddingVertical: 12,
                        borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                        borderTopColor: p.divider,
                        backgroundColor: pressed ? p.surface2 : "transparent",
                      })}
                    >
                      <HarnessAvatar harness={agent.harness} isShell={agent.isShell} size={34} />
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink }}>
                          {agentTitle(agent)}
                        </Text>
                        <Text numberOfLines={1} style={{ fontSize: 12.5, color: p.muted }}>
                          {meta || agent.harness}
                        </Text>
                      </View>
                      <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <BreathingDot color={p.almaDotWorking} active size={7} />
                        <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.faint }}>
                          {relTime(agent.statusSince ?? agent.updatedAt, now)}
                        </Text>
                        <MaterialCommunityIcons name="chevron-right" size={16} color={p.faint} />
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {/* Section 3: Settled / Done today */}
          {digest.doneAgents.length > 0 ? (
            <View style={{ gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 2 }}>
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>今日完成</Text>
                <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: p.faint }}>{digest.doneAgents.length}</Text>
              </View>
              <View
                style={{
                  backgroundColor: p.surface,
                  borderRadius: radius.md,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: p.divider,
                  overflow: "hidden",
                }}
              >
                {digest.doneAgents.map((agent, idx) => {
                  const meta = [agentSpace(agent), devices[agent.deviceId]?.name].filter(Boolean).join(" · ");
                  return (
                    <Pressable
                      key={agent.key}
                      accessibilityRole="button"
                      onPress={() => openAgent(agent.key)}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 11,
                        paddingHorizontal: 13,
                        paddingVertical: 12,
                        borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                        borderTopColor: p.divider,
                        backgroundColor: pressed ? p.surface2 : "transparent",
                      })}
                    >
                      <HarnessAvatar harness={agent.harness} isShell={agent.isShell} size={34} />
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink }}>
                          {agentTitle(agent)}
                        </Text>
                        <Text numberOfLines={1} style={{ fontSize: 12.5, color: p.muted }}>
                          {meta || agent.harness}
                        </Text>
                      </View>
                      <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: p.almaDotDone }} />
                        <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.faint }}>
                          {relTime(agent.statusSince ?? agent.updatedAt, now)}
                        </Text>
                        <MaterialCommunityIcons name="chevron-right" size={16} color={p.faint} />
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {/* Section 4: Recent Xiaoyang proactive notices */}
          {digest.notices.length > 0 ? (
            <View style={{ gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 2 }}>
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>动态播报</Text>
                <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: p.faint }}>{digest.notices.length}</Text>
              </View>
              <View
                style={{
                  backgroundColor: p.surface,
                  borderRadius: radius.md,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: p.divider,
                  overflow: "hidden",
                }}
              >
                {digest.notices.slice(0, 8).map((item, idx) => {
                  const n = item.notice!;
                  const look = noticeLook(n, p);
                  const linkedAgent = n.agent ? findAgent(n.agent) : undefined;
                  return (
                    <Pressable
                      key={item.id}
                      accessibilityRole="button"
                      onPress={() => {
                        if (linkedAgent) openAgent(linkedAgent.key);
                        else onJumpChat();
                      }}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "flex-start",
                        gap: 11,
                        paddingHorizontal: 13,
                        paddingVertical: 12,
                        borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                        borderTopColor: p.divider,
                        backgroundColor: pressed ? p.surface2 : "transparent",
                      })}
                    >
                      <View
                        style={{
                          width: 32,
                          height: 32,
                          borderRadius: 16,
                          backgroundColor: look.bg,
                          alignItems: "center",
                          justifyContent: "center",
                          marginTop: 1,
                        }}
                      >
                        <NoticeIcon look={look} size={15} />
                      </View>
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 }}>
                          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
                            {n.title}
                          </Text>
                          <Text style={{ flexShrink: 0, fontFamily: fonts.mono, fontSize: 11, color: p.faint }}>
                            {formatAlmaTimePeriod(item.ts, now)} {clock(item.ts)}
                          </Text>
                        </View>
                        {n.body ? (
                          <Text numberOfLines={2} style={{ fontSize: 12.5, lineHeight: 18, color: p.muted }}>
                            {n.body}
                          </Text>
                        ) : null}
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {/* Collapsible quiet footer (idle / offline agents) */}
          {digest.quietAgents.length > 0 ? (
            <View
              style={{
                backgroundColor: p.surface2,
                borderRadius: radius.md,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.divider,
                overflow: "hidden",
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: quietOpen }}
                onPress={() => setQuietOpen((v) => !v)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingHorizontal: 14,
                  paddingVertical: 12,
                  backgroundColor: pressed ? p.surface3 : "transparent",
                })}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <MaterialCommunityIcons name="sleep" size={16} color={p.faint} />
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>
                    另外 {digest.quietAgents.length} 个暂无新动态
                  </Text>
                </View>
                <MaterialCommunityIcons name={quietOpen ? "chevron-up" : "chevron-down"} size={18} color={p.faint} />
              </Pressable>
              {quietOpen
                ? digest.quietAgents.map((agent) => {
                    const online = Boolean(devices[agent.deviceId]?.online);
                    return (
                      <Pressable
                        key={agent.key}
                        accessibilityRole="button"
                        onPress={() => openAgent(agent.key)}
                        style={({ pressed }) => ({
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 10,
                          paddingHorizontal: 14,
                          paddingVertical: 10,
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderTopColor: p.divider,
                          backgroundColor: pressed ? p.surface3 : p.surface,
                          opacity: online ? 0.9 : 0.65,
                        })}
                      >
                        <HarnessAvatar harness={agent.harness} isShell={agent.isShell} dim={!online} size={28} />
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text numberOfLines={1} style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.ink }}>
                            {agentTitle(agent)}
                          </Text>
                          <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.faint }}>
                            {[agentSpace(agent), devices[agent.deviceId]?.name, online ? agentStatusLabel(agent) : "离线"].filter(Boolean).join(" · ")}
                          </Text>
                        </View>
                        <MaterialCommunityIcons name="chevron-right" size={15} color={p.faint} />
                      </Pressable>
                    );
                  })
                : null}
            </View>
          ) : null}
        </>
      )}
    </ScrollView>
  );
}

/**
 * Alma-style `例行` (Routines) view:
 * Scheduled reminders & watched-agent routines with 1-tap cancel, 1-tap RemindersSheet management,
 * and quick routine templates that instruct Xiaoyang directly.
 */
function AlmaRoutinesView({
  reminders,
  agentByKey,
  devices,
  now,
  padLeft,
  padRight,
  bottomPad,
  refreshing,
  onRefresh,
  onOpenSheet,
  onQuickPrompt,
  onError,
}: {
  reminders: Reminder[];
  agentByKey: Map<string, Agent>;
  devices: Record<string, Device>;
  now: number;
  padLeft: number;
  padRight: number;
  bottomPad: number;
  refreshing: boolean;
  onRefresh: () => void;
  onOpenSheet: () => void;
  onQuickPrompt: (prompt: string) => void;
  onError: (msg: string) => void;
}) {
  const p = usePalette();
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  const handleCancel = useCallback(
    async (id: string) => {
      if (cancellingId) return;
      setCancellingId(id);
      try {
        await cancelReminder(id);
      } catch (e) {
        onError((e as Error).message || "取消提醒失败");
      } finally {
        setCancellingId(null);
      }
    },
    [cancellingId, onError],
  );

  return (
    <ScrollView
      style={{ flex: 1 }}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} colors={[p.primary]} />}
      contentContainerStyle={{
        paddingLeft: padLeft,
        paddingRight: padRight,
        paddingTop: space.lg,
        paddingBottom: bottomPad,
        gap: space.lg,
      }}
    >
      {/* Header + 1-tap RemindersSheet management */}
      <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: space.md }}>
        <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 24, lineHeight: 30, letterSpacing: -0.3, color: p.ink }}>
            例行与提醒
          </Text>
          <Text style={{ fontSize: 13.5, color: p.muted }}>
            {reminders.length > 0 ? `${reminders.length} 项进行中 · 到点时${NAME}会在对话里叫你` : `让${NAME}定时汇报进展或盯着正在跑的任务`}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="打开提醒管理列表"
          onPress={onOpenSheet}
          style={({ pressed }) => ({
            height: 34,
            paddingHorizontal: 13,
            borderRadius: radius.pill,
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            backgroundColor: pressed ? p.primaryPressed : p.primary,
          })}
        >
          <MaterialCommunityIcons name="bell-outline" size={15} color={p.onPrimary} />
          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.onPrimary }}>管理</Text>
        </Pressable>
      </View>

      {/* Active scheduled reminders */}
      {reminders.length > 0 ? (
        <View style={{ gap: 6 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 2 }}>
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>已安排</Text>
            <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: p.faint }}>{reminders.length}</Text>
          </View>
          <View
            style={{
              backgroundColor: p.surface,
              borderRadius: radius.md,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
              overflow: "hidden",
            }}
          >
            {reminders.map((r, idx) => {
              const when = r.dueAt ? dueTime(r.dueAt, now) : null;
              const watch = r.agent ? (r.until === "blocked" ? "等它需要你" : "等它停下来") : null;
              const linkedAgent = r.agent ? agentByKey.get(r.agent) : undefined;
              const busyCancel = cancellingId === r.id;
              return (
                <View
                  key={r.id}
                  style={{
                    flexDirection: "row",
                    alignItems: "flex-start",
                    gap: 11,
                    paddingHorizontal: 13,
                    paddingVertical: 12,
                    borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                    borderTopColor: p.divider,
                  }}
                >
                  <View
                    style={{
                      width: 34,
                      height: 34,
                      borderRadius: 17,
                      backgroundColor: p.surface2,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: p.divider,
                      alignItems: "center",
                      justifyContent: "center",
                      marginTop: 1,
                    }}
                  >
                    <MaterialCommunityIcons
                      name={when ? "clock-outline" : "eye-outline"}
                      size={17}
                      color={when ? p.ink : p.almaDotWorking}
                    />
                  </View>
                  <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                    <Text numberOfLines={3} style={{ fontFamily: fonts.bodySemi, fontSize: 14.5, lineHeight: 20, color: p.ink }}>
                      {r.text}
                    </Text>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                      {when ? (
                        <Text style={{ fontSize: 12, color: p.muted }}>
                          <Text style={{ fontFamily: fonts.bodyBold, color: p.ink }}>{when.rel}</Text>
                          {" · "}
                          {when.abs}
                        </Text>
                      ) : null}
                      {watch ? (
                        <Text style={{ fontSize: 12, fontFamily: fonts.bodySemi, color: p.almaWorkingText }}>{watch}</Text>
                      ) : null}
                    </View>
                    {linkedAgent ? (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => openAgent(linkedAgent.key)}
                        style={({ pressed }) => ({
                          alignSelf: "flex-start",
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 6,
                          paddingHorizontal: 8,
                          paddingVertical: 4,
                          borderRadius: radius.pill,
                          backgroundColor: pressed ? p.surface3 : p.surface2,
                          borderWidth: StyleSheet.hairlineWidth,
                          borderColor: p.divider,
                        })}
                      >
                        <HarnessAvatar harness={linkedAgent.harness} isShell={linkedAgent.isShell} size={18} />
                        <Text numberOfLines={1} style={{ maxWidth: 180, fontSize: 12, fontFamily: fonts.bodySemi, color: p.ink }}>
                          {agentTitle(linkedAgent)}
                        </Text>
                        <Text style={{ fontSize: 11, color: p.faint }}>
                          {devices[linkedAgent.deviceId]?.name ?? agentStatusLabel(linkedAgent)}
                        </Text>
                        <MaterialCommunityIcons name="chevron-right" size={14} color={p.faint} />
                      </Pressable>
                    ) : null}
                  </View>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`取消提醒：${r.text.slice(0, 24)}`}
                    disabled={busyCancel}
                    onPress={() => void handleCancel(r.id)}
                    hitSlop={6}
                    style={({ pressed }) => ({
                      width: 34,
                      height: 34,
                      borderRadius: 17,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: pressed ? p.surface3 : "transparent",
                    })}
                  >
                    {busyCancel ? (
                      <ActivityIndicator size="small" color={p.muted} />
                    ) : (
                      <MaterialCommunityIcons name="close" size={17} color={p.faint} />
                    )}
                  </Pressable>
                </View>
              );
            })}
          </View>
        </View>
      ) : (
        <View
          style={{
            paddingVertical: space.lg,
            paddingHorizontal: space.lg,
            borderRadius: radius.md,
            backgroundColor: p.surface2,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: p.divider,
            gap: 6,
          }}
        >
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink }}>暂无运行中的例行提醒</Text>
          <Text style={{ fontSize: 13, lineHeight: 19, color: p.muted }}>
            点按下方快捷模板即可让{NAME}立刻创建，或切回「对话」用自然语言安排。
          </Text>
        </View>
      )}

      {/* Quick routine starter templates */}
      <View style={{ gap: 6 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 2 }}>
          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>快捷创建例行</Text>
        </View>
        <View
          style={{
            backgroundColor: p.surface,
            borderRadius: radius.md,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: p.divider,
            overflow: "hidden",
          }}
        >
          {ROUTINE_QUICK_PROMPTS.map((tpl, idx) => (
            <Pressable
              key={tpl.id}
              accessibilityRole="button"
              accessibilityLabel={`创建例行：${tpl.title}`}
              onPress={() => onQuickPrompt(tpl.prompt)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 11,
                paddingHorizontal: 13,
                paddingVertical: 12,
                borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                borderTopColor: p.divider,
                backgroundColor: pressed ? p.surface2 : "transparent",
              })}
            >
              <View
                style={{
                  width: 34,
                  height: 34,
                  borderRadius: 17,
                  backgroundColor: p.surface2,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: p.divider,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <MaterialCommunityIcons name={tpl.icon} size={17} color={p.ink} />
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink }}>
                  {tpl.title}
                </Text>
                <Text numberOfLines={1} style={{ fontSize: 12.5, color: p.muted }}>
                  {tpl.subtitle}
                </Text>
              </View>
              <MaterialCommunityIcons name="plus" size={18} color={p.muted} />
            </Pressable>
          ))}
        </View>
      </View>
    </ScrollView>
  );
}

function Welcome({ onPick, voice }: { onPick: (s: string) => void; voice: boolean }) {
  const p = usePalette();
  const { width, height } = useWindowDimensions();
  const layout = computeAlmaWelcomeLayout(width, height);
  return (
    <ScrollView
      style={{ flex: 1, overflow: "hidden" }}
      contentContainerStyle={{
        flexGrow: 1,
        alignItems: "center",
        justifyContent: layout.justify,
        paddingTop: layout.paddingTop,
        paddingBottom: layout.paddingBottom,
        paddingHorizontal: space.lg,
      }}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
      showsVerticalScrollIndicator={false}
      bounces={false}
    >
      <Pressable
        accessible={false}
        onPress={Keyboard.dismiss}
        style={{ width: "100%", alignItems: "center", gap: layout.gap }}
      >
        <XiaoyangMonoAvatar size={layout.avatarSize} />
        <Text style={{ fontFamily: fonts.bodyBold, fontSize: layout.titleSize, color: p.ink, letterSpacing: -0.2 }}>我是{NAME}</Text>
        <Text style={{ color: p.muted, textAlign: "center", lineHeight: 20, paddingHorizontal: layout.compact ? space.xs : space.lg, fontSize: layout.compact ? 13.5 : 14 }}>
          你所有电脑上的 Agent 我都盯着。问我谁在等你、谁跑完了，或者让我替你回一句{voice ? "；按麦克风可以直接说话" : ""}。
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: space.sm, paddingTop: layout.compact ? 4 : space.sm }}>
          {SUGGESTIONS.map((s) => (
            <Pressable
              key={s}
              accessibilityRole="button"
              onPress={() => onPick(s)}
              style={({ pressed }) => ({
                paddingHorizontal: space.md,
                paddingVertical: space.sm,
                borderRadius: radius.pill,
                backgroundColor: pressed ? p.surface3 : p.surface2,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.divider,
              })}
            >
              <Text style={{ color: p.ink, fontSize: 13.5, fontFamily: fonts.bodySemi }}>{s}</Text>
            </Pressable>
          ))}
        </View>
      </Pressable>
    </ScrollView>
  );
}

/** 小羊 is replying: a small bubble on her side of the chat with typing dots, like the agent chat's working pill. */
function Thinking({ label }: { label: string | null }) {
  const p = usePalette();
  // The dots stand in for the old trailing "…".
  const text = label && label !== "在想" ? `${NAME}正在处理${label}` : `${NAME}在想`;
  return (
    <View
      accessibilityLiveRegion="polite"
      accessibilityLabel={text}
      style={{
        alignSelf: "flex-start",
        maxWidth: "92%",
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        backgroundColor: p.surface2,
        borderWidth: 1,
        borderColor: p.divider,
        borderRadius: radius.card,
        borderBottomLeftRadius: 6,
        paddingLeft: space.md + 2,
        paddingRight: space.md,
        paddingVertical: 9,
      }}
    >
      <TypingDots color={p.primary} size={7} />
      <Text numberOfLines={1} style={{ flexShrink: 1, color: p.muted, fontSize: 13.5, fontFamily: fonts.bodySemi }}>
        {text}
      </Text>
    </View>
  );
}

const Bubble = memo(function Bubble({ item, onError }: { item: AssistantItem; onError: (m: string) => void }) {
  const p = usePalette();
  const scale = useSettings((s) => s.textScale);
  const styles = mdStyles(p, scale);

  if (item.action) return <ActionCard item={item} onError={onError} />;

  if (item.role === "notice" && item.notice) return <NoticeBubble item={item} />;

  if (item.role === "user") {
    return (
      <View style={{ alignSelf: "flex-end", maxWidth: "85%", gap: 3, alignItems: "flex-end" }}>
        <View style={{ backgroundColor: p.bubble, borderWidth: 1, borderColor: p.accentBorder, borderRadius: radius.card, borderBottomRightRadius: 6, paddingHorizontal: space.md, paddingVertical: 9 }}>
          <Text style={{ color: p.ink, fontSize: 15.5 * scale, lineHeight: 22 * scale }}>{item.text}</Text>
        </View>
        <Meta item={item} />
      </View>
    );
  }

  return (
    <View style={[{ alignSelf: "flex-start", gap: 4 }, item.via !== "voice" && hasList(item.text) ? { width: "92%" } : { maxWidth: "92%" }]}>
      <View style={{ backgroundColor: item.error ? p.errorContainer : p.surface2, borderWidth: 1, borderColor: item.error ? p.errorBorder : p.divider, borderRadius: radius.card, borderBottomLeftRadius: 6, paddingHorizontal: space.md, paddingVertical: 4 }}>
        {item.via === "voice" ? (
          <Text style={{ color: p.ink, fontSize: 15.5 * scale, lineHeight: 22 * scale, paddingVertical: 5 }}>{item.text}</Text>
        ) : (
          <Md style={styles}>{fixCjkEmphasis(item.text || "…")}</Md>
        )}
      </View>
      {item.steps?.length ? (
        <Text style={{ color: p.faint, fontSize: 12, paddingHorizontal: 4 }} numberOfLines={2}>
          {item.steps.join(" · ")}
        </Text>
      ) : null}
      <Meta item={item} />
    </View>
  );
});

function Meta({ item }: { item: AssistantItem }) {
  const p = usePalette();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 4 }}>
      {item.via === "voice" ? <CuteIcon name="mic" size={12} color={p.faint} strokeWidth={2.4} /> : null}
      <Text style={{ color: p.faint, fontSize: 11 }}>{clock(item.ts)}</Text>
    </View>
  );
}

const ACTION_STATE: Record<string, string> = { pending: "等你确认", running: "正在执行", done: "已完成", cancelled: "已取消", failed: "失败了", expired: "已作废" };

/** One icon per kind of thing the assistant asks to do. */
const ACTION_ICONS: Record<AssistantAction["kind"], "send-outline" | "keyboard-outline" | "plus-circle-outline" | "stop-circle-outline" | "close-circle-outline" | "view-dashboard-outline" | "restore"> = {
  send: "send-outline",
  keys: "keyboard-outline",
  create: "plus-circle-outline",
  interrupt: "stop-circle-outline",
  close: "close-circle-outline",
  herdr: "view-dashboard-outline",
  resume: "restore",
};

function ActionCard({ item, onError }: { item: AssistantItem; onError: (m: string) => void }) {
  const p = usePalette();
  const a = item.action!;
  const [working, setWorking] = useState<"confirm" | "cancel" | null>(null);
  const pending = a.state === "pending";
  async function decide(d: "confirm" | "cancel") {
    setWorking(d);
    try {
      await decideAction(a.id, d);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setWorking(null);
    }
  }
  const icon = ACTION_ICONS[a.kind] ?? "send-outline";
  const tone = a.state === "failed" ? p.error : a.state === "done" ? p.mint : pending ? p.accentText : p.faint;
  // A message says who got it, by the name the answer uses, and on which computer; the text itself is
  // shown once, in full, below (the summary repeats its first 80 characters). Older relays: the summary.
  const send = a.kind === "send" && !!a.text;
  const who = a.agentName || a.agentTitle;
  const head = send && who ? `发给「${who}」` : a.summary;
  const where = send ? [a.deviceName, a.agentTitle && a.agentTitle !== who ? a.agentTitle : undefined].filter(Boolean).join(" · ") : "";
  const agent = a.agent ? findAgent(a.agent) : undefined;
  return (
    <Card style={{ padding: space.md, gap: space.sm, backgroundColor: p.surface2, borderWidth: pending ? 1.5 : 1, borderColor: pending ? p.accentBorder : p.divider }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <MaterialCommunityIcons name={icon} size={18} color={p.ink} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ fontFamily: fonts.bodyBold, color: p.ink }}>{head}</Text>
          {where ? (
            <Text numberOfLines={1} style={{ color: p.faint, fontSize: 12 }}>
              {where}
            </Text>
          ) : null}
        </View>
      </View>
      {send ? (
        <View style={{ backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider, borderRadius: radius.sm, padding: space.sm }}>
          <Text selectable style={{ color: p.ink, lineHeight: 21 }}>
            {a.text}
          </Text>
        </View>
      ) : null}
      {send && a.said ? <SaidLine said={a.said} /> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
        <Text style={{ flexGrow: 1, flexShrink: 1, minWidth: 120, color: tone, fontSize: 12.5, fontFamily: fonts.bodySemi }}>{stateLine(a)}</Text>
        {pending ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexShrink: 0, marginLeft: "auto" }}>
            <PocketButton size="sm" variant="ghost" disabled={!!working} loading={working === "cancel"} onPress={() => void decide("cancel")}>
              取消
            </PocketButton>
            <PocketButton size="sm" icon="check" disabled={!!working} loading={working === "confirm"} onPress={() => void decide("confirm")}>
              确认执行
            </PocketButton>
          </View>
        ) : null}
      </View>
      {agent ? <AgentLink agentKey={agent.key} /> : null}
    </Card>
  );
}

/**
 * Where an action stands. A finished one is described by its own result ("发了，它正在忙这一轮…"):
 * "已完成" in front of it read as if the agent had finished the work.
 */
function stateLine(a: AssistantAction): string {
  if (a.state === "pending" || !a.result) return ACTION_STATE[a.state] ?? "";
  return a.state === "done" ? a.result : `${ACTION_STATE[a.state]} · ${a.result}`;
}

/** The person's own words a relayed message was made from: one line, tap for all of it. */
function SaidLine({ said }: { said: string }) {
  const p = usePalette();
  const [open, setOpen] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      accessibilityLabel={`你的原话：${said}`}
      accessibilityHint={open ? "点按收起" : "点按展开全文"}
      onPress={() => setOpen((v) => !v)}
      hitSlop={6}
      style={{ flexDirection: "row", alignItems: "flex-start", gap: 6, minHeight: 32, paddingHorizontal: 2, paddingTop: 2 }}
    >
      <MaterialCommunityIcons name="format-quote-open" size={15} color={p.faint} style={{ marginTop: 1 }} />
      <Text numberOfLines={open ? undefined : 1} style={{ flex: 1, color: p.muted, fontSize: 12.5, lineHeight: 18 }}>
        你的原话：{said}
      </Text>
      <MaterialCommunityIcons name={open ? "chevron-up" : "chevron-down"} size={16} color={p.faint} />
    </Pressable>
  );
}

/** Holds what is being typed itself, so a keystroke re-renders only the composer, not the chat. */
function Composer({
  value,
  onChangeText,
  onSend,
  onCall,
  sending,
  voice,
  inCall,
}: {
  value: string;
  onChangeText: (text: string) => void;
  onSend: (text: string) => Promise<boolean>;
  onCall: () => void;
  sending: boolean;
  voice: boolean;
  inCall: boolean;
}) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const textScale = useSettings((x) => x.textScale);
  const mobileUiV3 = useSettings((x) => x.mobileUiV3);
  const focused = useIsFocused();
  const { keyboardOpen } = useKeyboardState();
  const empty = !value.trim();
  const metrics = computeComposerBarMetrics(width, textScale);
  const v3Bar = computeV3TabBarMetrics(insets.bottom);
  const padLeft = horizontalPad(metrics.outerMargin, insets.left);
  const padRight = horizontalPad(metrics.outerMargin, insets.right);
  return (
    <View
      style={{
        flexShrink: 0,
        flexDirection: "row",
        alignItems: "flex-end",
        gap: space.sm,
        marginLeft: padLeft,
        marginRight: padRight,
        marginBottom: focused && keyboardOpen ? space.xs : mobileUiV3 ? v3Bar.composerBottomMargin : space.sm,
        backgroundColor: p.surface,
        borderWidth: 1,
        borderColor: p.divider,
        borderRadius: radius.xl,
        paddingLeft: space.lg,
        paddingRight: 5,
        paddingVertical: 5,
        shadowColor: p.shadow,
        shadowOpacity: p.dark ? 0.2 : 0.06,
        shadowRadius: 12,
        shadowOffset: { width: 0, height: 4 },
        elevation: p.dark ? 0 : 2,
      }}
    >
      <TextInput
        value={value}
        onChangeText={onChangeText}
        onFocus={bumpKeyboardShowSeq}
        placeholder={`和${NAME}说点什么…`}
        placeholderTextColor={p.faint}
        multiline
        style={{
          flex: 1,
          minWidth: 0,
          fontFamily: fonts.body,
          fontSize: 15.5 * textScale,
          color: p.ink,
          maxHeight: Math.max(120, Math.round(15.5 * textScale * 1.4 * 5) + 18),
          paddingVertical: 9,
        }}
        accessibilityLabel={`发给${NAME}的消息`}
      />
      {empty && voice && !inCall ? (
        <IconTile icon="mic" tone="primary" size={metrics.actionHeight} onPress={onCall} a11y={`和${NAME}语音通话`} />
      ) : (
        <SendPill
          width={metrics.sendWidth}
          height={metrics.actionHeight}
          disabled={empty || sending}
          onPress={() => void onSend(value)}
        />
      )}
    </View>
  );
}
