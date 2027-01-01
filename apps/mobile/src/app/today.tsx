import { memo, useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ComponentProps } from "react";
import { Platform, Pressable, RefreshControl, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { Text as PaperText } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { Device } from "@herdr-pocket/protocol";
import { HarnessAvatar, PageBackground, PocketToast } from "../components/ui";
import { PocketButton } from "../components/pocket";
import { MobileLivingCompanion } from "../components/MobileLivingCompanion";
import { MobileProjectOverviewStrip } from "../components/MobileProjectBotProxyCard";
import { MobileHomeQuickResumePill } from "../components/MobileQuickSessionStrip";
import { NoticeIcon, noticeLook } from "../components/notice";
import { openAgent } from "../components/agents";
import { loadAssistant, useAssistant } from "../lib/assistant";
import { useOptionalQueryClient } from "../lib/useOptionalQueryClient";
import { allAgents, findAgent, useLive, useSettings } from "../lib/store";
import { mobileRouter as router } from "../lib/routerReadiness";
import { useSyncedUiState } from "../lib/uiStateSync";
import { buildMobileQuickSessions, pickHomeQuickResumeSession, type QuickSessionItem } from "../lib/mobileQuickSessions";
import { createMobileCloseScope, getMobileSpaceClosingVersion, subscribeMobileSpaceClosing, type SpaceInfoLike } from "../lib/mobileSpaceDelete";
import { formatAlmaTimePeriod, formatAlmaTodayDate, summarizeTodayDigest, type AlmaTodayDigest } from "../lib/almaMobile";
import { resolveAssistantDisplayName, type MobileCompanionMood } from "../lib/mobileCompanion";
import { agentSpace, agentTitle, relTime } from "../lib/format";
import { resolvePlatformTextSelectable } from "../lib/mobileRenderStability";
import { horizontalPad } from "../lib/layoutMetrics";
import { resolveStandaloneScrollBottomPad, solveMobileNavClearance } from "../lib/mobileNavClearance";
import { pingNow } from "../lib/relay";
import { useKeyboardState } from "../lib/useKeyboardState";
import { usePalette } from "../theme/theme";
import { agentStatusLabel, fonts, radius, space, type Palette } from "../theme/tokens";

// Relative time labels are minute-granular, as on the calendar screen.
const RELATIVE_TIME_REFRESH_MS = 60_000;

export default function TodayScreen() {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const { height: winHeight } = useWindowDimensions();
  const { keyboardOpen, keyboardHeight, keyboardScreenY } = useKeyboardState();
  const padLeft = horizontalPad(space.lg, insets.left);
  const padRight = horizontalPad(space.lg, insets.right);
  const navClearance = useMemo(
    () =>
      solveMobileNavClearance({
        platform: Platform.OS === "ios" ? "ios" : Platform.OS === "android" ? "android" : "web",
        windowHeight: winHeight,
        safeBottomInset: insets.bottom,
        tabBarMode: "none",
        keyboardOpen,
        keyboardHeight,
        keyboardScreenY,
        keyboardConsumedByAncestor: false,
      }),
    [insets.bottom, keyboardHeight, keyboardOpen, keyboardScreenY, winHeight],
  );
  const name = useSettings(s => resolveAssistantDisplayName(s.assistantCustomName));
  const reminders = useAssistant(s => s.reminders);
  const busy = useAssistant(s => s.busy);
  const online = useLive(s => s.link === "online");
  const [now, setNow] = useState(Date.now);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(() => {
    setRefreshing(true);
    pingNow();
    void loadAssistant().catch(() => setError("刷新失败，请检查连接")).finally(() => {
      setNow(Date.now());
      setRefreshing(false);
    });
  }, []);
  useEffect(() => {
    refresh();
    const minute = setInterval(() => setNow(Date.now()), RELATIVE_TIME_REFRESH_MS);
    return () => clearInterval(minute);
  }, [refresh]);
  return (
    <PageBackground style={{ flex: 1, minHeight: 0, overflow: "hidden" }}>
      <HomeQuickResumeSlot palette={p} padLeft={padLeft} padRight={padRight} online={online} />
      <ProjectOverviewSlot palette={p} padLeft={padLeft} padRight={padRight} />
      <AlmaTodayTabContainer
        reminders={reminders}
        now={now}
        padLeft={padLeft}
        padRight={padRight}
        bottomPad={navClearance.scrollContentBottomPad}
        viewportBottomInset={navClearance.scrollViewportBottomMargin}
        refreshing={refreshing}
        companionName={name}
        mood={busy ? "thinking" : "idle"}
        onRefresh={refresh}
        onJumpChat={() => router.navigate("/")}
        onOpenAgents={() => router.navigate("/agents")}
      />
      <PocketToast visible={!!error} message={error} tone="error" bottom={navClearance.toastBottomOffset} onDismiss={() => setError(null)} />
    </PageBackground>
  );
}

function clock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function Text({ selectable, ...rest }: ComponentProps<typeof PaperText>) {
  return <PaperText {...rest} selectable={resolvePlatformTextSelectable(selectable, Platform.OS)} />;
}

const ProjectOverviewSlot = memo(function ProjectOverviewSlot({
  palette: p, padLeft, padRight,
}: { palette: Palette; padLeft: number; padRight: number }) {
  const items = useAssistant((s) => s.items);
  return <MobileProjectOverviewStrip palette={p} inlineItems={items} padLeft={padLeft} padRight={padRight} onEnterProject={() => router.navigate("/agents")} />;
});

const EMPTY_HOME_QUICK_KEYS: readonly string[] = [];

const HomeQuickResumeSlot = memo(function HomeQuickResumeSlot({
  palette: p,
  padLeft,
  padRight,
  online,
}: {
  palette: Palette;
  padLeft: number;
  padRight: number;
  online: boolean;
}) {
  const agentsByHost = useLive((s) => s.agents);
  const devices = useLive((s) => s.devices);
  const recentAgentKeys = useSettings((s) => s.recentAgentKeys) ?? EMPTY_HOME_QUICK_KEYS;
  const pinnedAgentKeys = useSettings((s) => s.pinnedAgentKeys) ?? EMPTY_HOME_QUICK_KEYS;
  const showShells = useSettings((s) => s.showShells) ?? false;
  const remoteFocusAgentKey = useSyncedUiState((s) => s.pendingRemoteFocus?.selectedAgentKey ?? null);
  const qc = useOptionalQueryClient();
  const closeScope = useMemo(() => createMobileCloseScope("home", qc), [qc]);
  const closeVer = useSyncExternalStore(subscribeMobileSpaceClosing, getMobileSpaceClosingVersion, getMobileSpaceClosingVersion);
  const topSession = useMemo(() => {
    if (!online) return null;
    const list = buildMobileQuickSessions({
      agentsByHost,
      devices,
      recentAgentKeys,
      pinnedAgentKeys,
      remoteFocusAgentKey,
      showShells,
      getSpaces: (id) => qc?.getQueryData?.<{ spaces?: readonly SpaceInfoLike[] }>(["spaces.list", id])?.spaces,
      scopeToken: `${closeScope}:${closeVer}`,
    });
    return pickHomeQuickResumeSession(list);
  }, [agentsByHost, closeScope, closeVer, devices, online, pinnedAgentKeys, qc, recentAgentKeys, remoteFocusAgentKey, showShells]);
  const handleOpen = useCallback((item: QuickSessionItem) => {
    openAgent(item.key, item.agent.isShell ? "terminal" : "chat");
  }, []);
  return <MobileHomeQuickResumePill item={topSession} palette={p} padLeft={padLeft} padRight={padRight} onOpen={handleOpen} />;
});

/** Mounts `useLive.agents` + `summarizeTodayDigest` ONLY while the `今日` segment is visible. */
function AlmaTodayTabContainer({
  reminders,
  now,
  padLeft,
  padRight,
  bottomPad,
  viewportBottomInset,
  refreshing,
  companionName,
  mood,
  onRefresh,
  onJumpChat,
  onOpenAgents,
}: {
  reminders: readonly import("@herdr-pocket/protocol").Reminder[];
  now: number;
  padLeft: number;
  padRight: number;
  bottomPad: number;
  viewportBottomInset: number;
  refreshing: boolean;
  companionName: string;
  mood: MobileCompanionMood;
  onRefresh: () => void;
  onJumpChat: () => void;
  onOpenAgents: () => void;
}) {
  const items = useAssistant((s) => s.items);
  const devices = useLive((s) => s.devices);
  const agentsMap = useLive((s) => s.agents);
  const allAgentList = useMemo(() => allAgents(agentsMap), [agentsMap]);
  const digest = useMemo(
    () => summarizeTodayDigest({ agents: allAgentList, devices, items, reminders }),
    [allAgentList, devices, items, reminders],
  );
  return (
    <AlmaTodayView
      digest={digest}
      devices={devices}
      now={now}
      padLeft={padLeft}
      padRight={padRight}
      bottomPad={scrollBottomPadSafe(bottomPad)}
      viewportBottomInset={viewportBottomInset}
      refreshing={refreshing}
      companionName={companionName}
      mood={mood}
      onRefresh={onRefresh}
      onJumpChat={onJumpChat}
      onOpenAgents={onOpenAgents}
    />
  );
}

function scrollBottomPadSafe(bottomPad: number): number {
  return Number.isFinite(bottomPad) && bottomPad > 0
    ? bottomPad
    : resolveStandaloneScrollBottomPad(0);
}

/**
 * `今日` (Today) daily digest:
 * Date headline + concise summary counts + grouped hairline sections
 * (`需要你`, `进行中`, `今日完成`, `动态播报`, collapsible quiet footer).
 */
function AlmaTodayView({
  digest,
  devices,
  now,
  padLeft,
  padRight,
  bottomPad,
  viewportBottomInset,
  refreshing,
  companionName,
  mood,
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
  viewportBottomInset: number;
  refreshing: boolean;
  companionName: string;
  mood: MobileCompanionMood;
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
      style={{ flex: 1, minHeight: 0, marginBottom: viewportBottomInset }}
      scrollIndicatorInsets={{ bottom: bottomPad }}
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
          <MobileLivingCompanion mood={mood} size={64} staticOnly />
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
              问问{companionName}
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
                <View style={{ minWidth: 20, height: 20, borderRadius: 10, paddingHorizontal: 6, backgroundColor: p.almaDotBlocked, alignItems: "center", justifyContent: "center" }}>
                  <Text style={{ fontFamily: fonts.monoBold, fontSize: 11, color: p.onPrimary }}>{digest.counts.needsYou}</Text>
                </View>
              </View>
              <View style={{ backgroundColor: p.surface, borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, overflow: "hidden" }}>
                {digest.pendingActions.map((item, idx) => (
                  <Pressable key={item.id} accessibilityRole="button" onPress={onJumpChat} style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 11, paddingHorizontal: 13, paddingVertical: 12, borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth, borderTopColor: p.divider, backgroundColor: pressed ? p.surface2 : "transparent" })}>
                    <View style={{ width: 34, height: 34, borderRadius: 17, backgroundColor: p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, alignItems: "center", justifyContent: "center" }}>
                      <MaterialCommunityIcons name="hand-back-right-outline" size={17} color={p.almaDotBlocked} />
                    </View>
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink }}>{item.action?.summary || "等待确认的操作"}</Text>
                      <Text numberOfLines={1} style={{ fontSize: 12.5, color: p.muted }}>{item.action?.deviceName ? `${item.action.deviceName} · ` : ""}点按回对话确认执行</Text>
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
                    <Pressable key={agent.key} accessibilityRole="button" onPress={() => openAgent(agent.key)} style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 11, paddingHorizontal: 13, paddingVertical: 12, borderTopWidth: rowIdx === 0 ? 0 : StyleSheet.hairlineWidth, borderTopColor: p.divider, backgroundColor: pressed ? p.surface2 : "transparent" })}>
                      <HarnessAvatar harness={agent.harness} isShell={agent.isShell} size={34} />
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink }}>{agentTitle(agent)}</Text>
                        <Text numberOfLines={1} style={{ fontSize: 12.5, color: p.muted }}>{meta || agent.harness}</Text>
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
              <View style={{ backgroundColor: p.surface, borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, overflow: "hidden" }}>
                {digest.workingAgents.map((agent, idx) => {
                  const meta = [agentSpace(agent), devices[agent.deviceId]?.name].filter(Boolean).join(" · ");
                  return (
                    <Pressable key={agent.key} accessibilityRole="button" onPress={() => openAgent(agent.key)} style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 11, paddingHorizontal: 13, paddingVertical: 12, borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth, borderTopColor: p.divider, backgroundColor: pressed ? p.surface2 : "transparent" })}>
                      <HarnessAvatar harness={agent.harness} isShell={agent.isShell} size={34} />
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink }}>{agentTitle(agent)}</Text>
                        <Text numberOfLines={1} style={{ fontSize: 12.5, color: p.muted }}>{meta || agent.harness}</Text>
                      </View>
                      <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: p.almaDotWorking }} />
                        <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.faint }}>{relTime(agent.statusSince ?? agent.updatedAt, now)}</Text>
                        <MaterialCommunityIcons name="chevron-right" size={16} color={p.faint} />
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {/* Section 3: Settled / Done today (monochrome check — zero green dot) */}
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
                        <MaterialCommunityIcons name="check" size={14} color={p.muted} />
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

          {/* Section 4: Recent proactive notices */}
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
                  minHeight: 44,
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
